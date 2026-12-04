//! The PTY host: the chats' pseudo-consoles in a small background process of their own (this same
//! program started with `--pty-host`, from a copy of itself so an update can replace the app's
//! executable while it runs). Chats keep running while the app restarts — an update, a relaunch, a
//! crash — and the next start picks them back up with their screen, like a terminal multiplexer's
//! server. The host ends by itself once it has had no terminal and no app for a while.
//!
//! The app talks to it over a named pipe (this user, this machine), in frames of
//! `[u32 length (kind + payload), little-endian][u8 kind][payload]`; `tag` names one terminal for
//! one app (a new tag each time a terminal is started or picked back up, so a late message about
//! the previous process under the same chat id is never taken for the new one's):
//!
//!     app → host                                         host → app
//!     H {token}                hello (first, or the      h {ok}
//!                              pipe is closed)
//!     S {tag,id,app,line,cwd,  start a terminal          r {tag,ok,error}
//!        env,cols,rows}
//!     A {tag,id,cols,rows}     pick a running one up     r {tag,ok}, then d: its recent output
//!     W tag bytes              keystrokes                d tag bytes    output
//!     Z {tag,cols,rows}        resize                    x tag i32      it ended (exit code)
//!     K {tag}                  end it
//!     L {tag}                  ids still running         l {tag,ids}
//!     Q                        end every terminal
//!
//! (`tag` and the exit code in binary frames are little-endian u32 / i32.)

const std = @import("std");
const builtin = @import("builtin");
const core = @import("core.zig");
const pty = @import("pty.zig");
const Allocator = std.mem.Allocator;
const c = if (core.is_windows) core.host.win.c else struct {};

/// The command-line flag that makes this program the host.
pub const arg = "--pty-host";

/// What a picked-up terminal gets back of its screen: its last output, as it came.
const ring_max = 512 * 1024;
/// A host with no terminal and no app for this long ends.
const idle_exit_ms = 30 * 1000;
/// Terminals no app took back within this long of an app being there end (bottom-panel shells,
/// chats closed while the app was away…).
const unclaimed_ms = 60 * 1000;
/// With no app at all for this long, everything ends.
const abandoned_ms = 12 * 3600 * 1000;

// ---------------- names ----------------

/// `vn.tinjs.vibecode[.dev].ptyhost.<hash of the profile folder>`: one host per user profile and
/// build kind, so a dev copy (with its own STUDIO_USER_DATA) never meets the installed app's.
fn baseName(a: Allocator) ![]u8 {
    const profile = try core.lower(a, core.userData());
    return std.fmt.allocPrint(a, "{s}{s}.ptyhost.{x:0>16}", .{ core.host.win.identifier, if (core.debug) ".dev" else "", std.hash.Fnv1a_64.hash(profile) });
}

fn pipeName(a: Allocator) ![:0]u16 {
    return core.wide(a, try std.mem.concat(a, u8, &.{ "\\\\.\\pipe\\", try baseName(a) }));
}

fn tokenPath(a: Allocator) ![]u8 {
    return core.dataPath(a, &.{"pty-host.token"});
}

// ---------------- the pipe ----------------

/// One end of the pipe, opened for overlapped I/O: a read and a write can then be under way at the
/// same time from two threads (on a plain handle Windows runs them one after the other, and a
/// read waiting for the other side would hold up every write).
const Pipe = struct {
    h: c.HANDLE,
    read_ev: c.HANDLE,
    write_ev: c.HANDLE,
    write_mutex: core.Mutex = .{},

    fn init(h: c.HANDLE) !Pipe {
        const r = c.CreateEventW(null, 1, 0, null) orelse return error.NoEvent;
        const w = c.CreateEventW(null, 1, 0, null) orelse {
            _ = c.CloseHandle(r);
            return error.NoEvent;
        };
        return .{ .h = h, .read_ev = r, .write_ev = w };
    }

    fn close(p: *Pipe) void {
        _ = c.CloseHandle(p.h);
        _ = c.CloseHandle(p.read_ev);
        _ = c.CloseHandle(p.write_ev);
    }

    /// One read or write; the bytes it moved, null when the pipe is broken.
    fn transfer(p: *Pipe, comptime read: bool, buf: [*]u8, len: usize) ?usize {
        var ov = std.mem.zeroes(c.OVERLAPPED);
        ov.hEvent = if (read) p.read_ev else p.write_ev;
        var n: c.DWORD = 0;
        const size: c.DWORD = @intCast(@min(len, 1 << 20));
        const ok = if (read) c.ReadFile(p.h, buf, size, &n, &ov) else c.WriteFile(p.h, buf, size, &n, &ov);
        if (ok == 0) {
            if (c.GetLastError() != c.ERROR_IO_PENDING) return null;
            if (c.GetOverlappedResult(p.h, &ov, &n, 1) == 0) return null;
        }
        return n;
    }

    fn readExact(p: *Pipe, buf: []u8) bool {
        var got: usize = 0;
        while (got < buf.len) {
            const n = p.transfer(true, buf.ptr + got, buf.len - got) orelse return false;
            if (n == 0) return false;
            got += n;
        }
        return true;
    }

    fn writeAll(p: *Pipe, data: []const u8) bool {
        var done: usize = 0;
        while (done < data.len) {
            const n = p.transfer(false, @constCast(data.ptr + done), data.len - done) orelse return false;
            if (n == 0) return false;
            done += n;
        }
        return true;
    }

    /// The next frame (kind, payload in `a`); null when the pipe is broken or the frame is bad.
    fn readFrame(p: *Pipe, a: Allocator) ?Frame {
        var head: [5]u8 = undefined;
        if (!p.readExact(&head)) return null;
        const len = std.mem.readInt(u32, head[0..4], .little);
        if (len == 0 or len > 64 << 20) return null;
        const payload = a.alloc(u8, len - 1) catch return null;
        if (!p.readExact(payload)) return null;
        return .{ .kind = head[4], .payload = payload };
    }

    /// One frame of `parts` put end to end; false when the pipe is broken.
    fn send(p: *Pipe, kind: u8, parts: []const []const u8) bool {
        var len: usize = 1;
        for (parts) |x| len += x.len;
        var head: [5]u8 = undefined;
        std.mem.writeInt(u32, head[0..4], @intCast(len), .little);
        head[4] = kind;
        p.write_mutex.lock();
        defer p.write_mutex.unlock();
        if (!p.writeAll(&head)) return false;
        for (parts) |x| if (!p.writeAll(x)) return false;
        return true;
    }

    fn sendJson(p: *Pipe, kind: u8, v: anytype) bool {
        const json = core.toJson(core.gpa, v) catch return false;
        defer core.gpa.free(json);
        return p.send(kind, &.{json});
    }
};

const Frame = struct { kind: u8, payload: []u8 };

fn tagBytes(tag: u32) [4]u8 {
    var b: [4]u8 = undefined;
    std.mem.writeInt(u32, &b, tag, .little);
    return b;
}

/// The tag in front of a binary payload, and what follows it.
fn splitTag(payload: []const u8) ?struct { tag: u32, rest: []const u8 } {
    if (payload.len < 4) return null;
    return .{ .tag = std.mem.readInt(u32, payload[0..4], .little), .rest = payload[4..] };
}

const TagOnly = struct { tag: u32 };

// ================================ the host ================================

/// One terminal of the host: its recent output and the apps it goes to.
const Term = struct {
    id: []u8,
    mutex: core.Mutex = .{},
    /// recent output; trimmed to `ring_max` once it is twice that
    ring: std.ArrayList(u8) = .empty,
    attached: std.ArrayList(Attached) = .empty,
    /// since when no app has had it
    orphan_since: u64 = 0,
    ended: bool = false,

    /// The session's output (on its forwarder thread): kept, and handed to every app that has it.
    fn sink(ctx: *anyopaque, msg: pty.PtyMsg) void {
        const t: *Term = @ptrCast(@alignCast(ctx));
        t.mutex.lock();
        defer t.mutex.unlock();
        switch (msg) {
            .data => |d| {
                t.ring.appendSlice(core.gpa, d) catch {};
                if (t.ring.items.len > 2 * ring_max) {
                    const keep = t.ring.items.len - ring_max;
                    std.mem.copyForwards(u8, t.ring.items[0..ring_max], t.ring.items[keep..]);
                    t.ring.shrinkRetainingCapacity(ring_max);
                }
                for (t.attached.items) |at| {
                    const tb = tagBytes(at.tag);
                    _ = at.client.pipe.send('d', &.{ &tb, d });
                }
            },
            .exit => |code| {
                t.ended = true;
                var cb: [4]u8 = undefined;
                std.mem.writeInt(i32, &cb, code, .little);
                for (t.attached.items) |at| {
                    const tb = tagBytes(at.tag);
                    _ = at.client.pipe.send('x', &.{ &tb, &cb });
                }
            },
        }
    }

    /// The session is gone (nothing more comes through `sink`): forget the terminal.
    fn release(ctx: *anyopaque) void {
        const t: *Term = @ptrCast(@alignCast(ctx));
        state_mutex.lock();
        for (terms.items, 0..) |x, i| if (x == t) {
            _ = terms.orderedRemove(i);
            break;
        };
        for (clients.items) |cl| cl.forget(t);
        state_mutex.unlock();
        // an app taking it back up found it before it left the list: let it finish with it
        t.mutex.lock();
        t.mutex.unlock();
        t.ring.deinit(core.gpa);
        t.attached.deinit(core.gpa);
        core.gpa.free(t.id);
        core.gpa.destroy(t);
    }

    /// Its recent output from the start of a line (a cut mid-way through an escape sequence or a
    /// character would show as garbage).
    fn replay(t: *const Term) []const u8 {
        const r = t.ring.items;
        if (r.len <= ring_max) return r;
        const tail = r[r.len - ring_max ..];
        const nl = std.mem.indexOfScalar(u8, tail, '\n') orelse return tail;
        return tail[nl + 1 ..];
    }

    /// With `mutex` held.
    fn detach(t: *Term, cl: *Client) void {
        var i: usize = 0;
        while (i < t.attached.items.len) {
            if (t.attached.items[i].client == cl) _ = t.attached.swapRemove(i) else i += 1;
        }
        if (t.attached.items.len == 0) t.orphan_since = core.monoMs();
    }
};

const Attached = struct { client: *Client, tag: u32 };

/// One app connected to the host.
const Client = struct {
    pipe: Pipe,
    /// its tags → the terminal each stands for (under `state_mutex`)
    tags: std.AutoHashMapUnmanaged(u32, *Term) = .empty,

    /// With `state_mutex` held.
    fn forget(cl: *Client, t: *Term) void {
        var it = cl.tags.iterator();
        while (it.next()) |e| if (e.value_ptr.* == t) {
            cl.tags.removeByPtr(e.key_ptr);
            return;
        };
    }

    fn termOf(cl: *Client, tag: u32) ?*Term {
        state_mutex.lock();
        defer state_mutex.unlock();
        return cl.tags.get(tag);
    }
};

var state_mutex: core.Mutex = .{};
/// every terminal whose session is not released yet; under `state_mutex`
var terms: std.ArrayList(*Term) = .empty;
var clients: std.ArrayList(*Client) = .empty;
/// when an app last said hello / was last connected (monotonic ms)
var last_hello: u64 = 0;
var last_client: u64 = 0;
var token: [48]u8 = undefined;

/// The host's main (`--pty-host`): returns when it has had nothing to do for a while.
pub fn run() void {
    if (!core.is_windows) return;
    var arena: std.heap.ArenaAllocator = .init(core.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const base = baseName(a) catch return;
    // one host per name: a second one started in a race leaves at once
    const mutex_name = core.wide(a, std.mem.concat(a, u8, &.{ "Local\\", base }) catch return) catch return;
    const instance = c.CreateMutexW(null, 0, mutex_name.ptr) orelse return;
    defer _ = c.CloseHandle(instance);
    if (c.GetLastError() == c.ERROR_ALREADY_EXISTS) return;

    // the apps prove they are this user's by the token in the profile folder
    var bytes: [24]u8 = undefined;
    core.io.random(&bytes);
    token = std.fmt.bytesToHex(bytes, .lower);
    core.writeAtomic(tokenPath(a) catch return, &token) catch return;

    pty.setHostMode();
    last_client = core.monoMs();
    const watch = std.Thread.spawn(.{}, watchLoop, .{}) catch return;
    watch.detach();
    acceptLoop(pipeName(a) catch return);
}

fn acceptLoop(name: [:0]const u16) void {
    var first = true;
    while (true) {
        const flags: c.DWORD = @as(c.DWORD, c.PIPE_ACCESS_DUPLEX) | @as(c.DWORD, c.FILE_FLAG_OVERLAPPED) | (if (first) @as(c.DWORD, c.FILE_FLAG_FIRST_PIPE_INSTANCE) else 0);
        const h = c.CreateNamedPipeW(name.ptr, flags, c.PIPE_TYPE_BYTE | c.PIPE_READMODE_BYTE | c.PIPE_WAIT | c.PIPE_REJECT_REMOTE_CLIENTS, c.PIPE_UNLIMITED_INSTANCES, 64 * 1024, 64 * 1024, 0, null);
        if (h == c.INVALID_HANDLE_VALUE) {
            // the name belongs to another process: not ours to serve
            if (first) return;
            core.sleepMs(1000);
            continue;
        }
        first = false;
        var pipe = Pipe.init(h) catch {
            _ = c.CloseHandle(h);
            core.sleepMs(1000);
            continue;
        };
        if (!connected(&pipe)) {
            pipe.close();
            continue;
        }
        const cl = core.gpa.create(Client) catch {
            pipe.close();
            continue;
        };
        cl.* = .{ .pipe = pipe };
        const t = std.Thread.spawn(.{ .stack_size = 1 << 20 }, serve, .{cl}) catch {
            pipe.close();
            core.gpa.destroy(cl);
            continue;
        };
        t.detach();
    }
}

/// Waits for an app to open this instance of the pipe.
fn connected(p: *Pipe) bool {
    var ov = std.mem.zeroes(c.OVERLAPPED);
    ov.hEvent = p.read_ev;
    if (c.ConnectNamedPipe(p.h, &ov) != 0) return true;
    switch (c.GetLastError()) {
        c.ERROR_PIPE_CONNECTED => return true,
        c.ERROR_IO_PENDING => {
            var n: c.DWORD = 0;
            return c.GetOverlappedResult(p.h, &ov, &n, 1) != 0;
        },
        else => return false,
    }
}

/// One app, until it goes.
fn serve(cl: *Client) void {
    defer drop(cl);
    {
        var arena: std.heap.ArenaAllocator = .init(core.gpa);
        defer arena.deinit();
        const f = cl.pipe.readFrame(arena.allocator()) orelse return;
        if (f.kind != 'H') return;
        const hello = core.fromJson(struct { token: []const u8 }, arena.allocator(), f.payload) catch return;
        if (!std.mem.eql(u8, hello.token, &token)) return;
        state_mutex.lock();
        clients.append(core.gpa, cl) catch {
            state_mutex.unlock();
            return;
        };
        last_hello = core.monoMs();
        state_mutex.unlock();
        if (!cl.pipe.sendJson('h', .{ .ok = true })) return;
    }
    while (true) {
        var arena: std.heap.ArenaAllocator = .init(core.gpa);
        defer arena.deinit();
        const f = cl.pipe.readFrame(arena.allocator()) orelse return;
        handle(arena.allocator(), cl, f) catch |e| std.log.warn("pty host: '{c}' {s}", .{ f.kind, @errorName(e) });
    }
}

/// The app went away: its terminals carry on, without it.
fn drop(cl: *Client) void {
    state_mutex.lock();
    for (clients.items, 0..) |x, i| if (x == cl) {
        _ = clients.swapRemove(i);
        break;
    };
    for (terms.items) |t| {
        t.mutex.lock();
        t.detach(cl);
        t.mutex.unlock();
    }
    cl.tags.deinit(core.gpa);
    state_mutex.unlock();
    // nothing refers to it any more (a terminal's output is sent holding the terminal's lock)
    cl.pipe.close();
    core.gpa.destroy(cl);
}

const SpawnReq = struct {
    tag: u32,
    id: []const u8,
    app: ?[]const u8 = null,
    line: []const u8,
    cwd: []const u8,
    env: []const [2][]const u8,
    cols: u16,
    rows: u16,
};

fn handle(a: Allocator, cl: *Client, f: Frame) !void {
    switch (f.kind) {
        'S' => {
            const r = try core.fromJson(SpawnReq, a, f.payload);
            var env: std.process.Environ.Map = .init(a);
            for (r.env) |kv| try env.put(kv[0], kv[1]);
            const t = try newTerm(r.id);
            t.attached.append(core.gpa, .{ .client = cl, .tag = r.tag }) catch {};
            state_mutex.lock();
            terms.append(core.gpa, t) catch {};
            cl.tags.put(core.gpa, r.tag, t) catch {};
            state_mutex.unlock();
            var fail: core.Fail = .{};
            pty.startWith(a, r.id, .{ .app = r.app, .line = r.line }, r.cwd, &env, r.cols, r.rows, .{ .sink = Term.sink, .release = Term.release, .ctx = t }, &fail) catch |e| {
                // it never started: no release will come
                state_mutex.lock();
                for (terms.items, 0..) |x, i| if (x == t) {
                    _ = terms.orderedRemove(i);
                    break;
                };
                cl.forget(t);
                state_mutex.unlock();
                t.attached.deinit(core.gpa);
                core.gpa.free(t.id);
                core.gpa.destroy(t);
                _ = cl.pipe.sendJson('r', .{ .tag = r.tag, .ok = false, .@"error" = fail.text(e) });
                return;
            };
            _ = cl.pipe.sendJson('r', .{ .tag = r.tag, .ok = true, .@"error" = "" });
        },
        'A' => {
            const r = try core.fromJson(struct { tag: u32, id: []const u8, cols: u16, rows: u16 }, a, f.payload);
            state_mutex.lock();
            // the newest one under that id (an older one may still be on its way out)
            var found: ?*Term = null;
            var i = terms.items.len;
            while (i > 0) {
                i -= 1;
                const t = terms.items[i];
                if (std.mem.eql(u8, t.id, r.id) and !t.ended and pty.isAlive(r.id)) {
                    found = t;
                    break;
                }
            }
            const t = found orelse {
                state_mutex.unlock();
                _ = cl.pipe.sendJson('r', .{ .tag = r.tag, .ok = false, .@"error" = "" });
                return;
            };
            cl.tags.put(core.gpa, r.tag, t) catch {};
            // its answer, its screen so far and from then on its output, in that order
            t.mutex.lock();
            state_mutex.unlock();
            _ = cl.pipe.sendJson('r', .{ .tag = r.tag, .ok = true, .@"error" = "" });
            const tb = tagBytes(r.tag);
            _ = cl.pipe.send('d', &.{ &tb, t.replay() });
            t.attached.append(core.gpa, .{ .client = cl, .tag = r.tag }) catch {};
            t.mutex.unlock();
            // a resize repaints the whole screen (and the program redraws), whatever the replay
            // missed; one row less first, in case the size is the same
            const id = try core.gpa.dupe(u8, r.id);
            core.spawn(repaint, .{ id, r.cols, r.rows });
        },
        'W' => {
            const w = splitTag(f.payload) orelse return error.BadFrame;
            const t = cl.termOf(w.tag) orelse return;
            _ = pty.writeId(t.id, w.rest);
        },
        'Z' => {
            const r = try core.fromJson(struct { tag: u32, cols: u16, rows: u16 }, a, f.payload);
            const t = cl.termOf(r.tag) orelse return;
            pty.resizeId(t.id, r.cols, r.rows);
        },
        'K' => {
            const r = try core.fromJson(TagOnly, a, f.payload);
            state_mutex.lock();
            const t = cl.tags.get(r.tag);
            _ = cl.tags.remove(r.tag);
            state_mutex.unlock();
            if (t) |x| pty.killId(x.id);
        },
        'L' => {
            const r = try core.fromJson(TagOnly, a, f.payload);
            var ids: std.ArrayList([]const u8) = .empty;
            state_mutex.lock();
            for (terms.items) |t| if (!t.ended and pty.isAlive(t.id)) ids.append(a, a.dupe(u8, t.id) catch continue) catch {};
            state_mutex.unlock();
            _ = cl.pipe.sendJson('l', .{ .tag = r.tag, .ids = ids.items });
        },
        'Q' => pty.killAll(),
        else => return error.UnknownFrame,
    }
}

fn newTerm(id: []const u8) !*Term {
    const t = try core.gpa.create(Term);
    errdefer core.gpa.destroy(t);
    t.* = .{ .id = try core.gpa.dupe(u8, id) };
    return t;
}

fn repaint(id: []u8, cols: u16, rows: u16) void {
    defer core.gpa.free(id);
    pty.resizeId(id, cols, if (rows > 2) rows - 1 else rows + 1);
    core.sleepMs(60);
    pty.resizeId(id, cols, rows);
}

/// Ends what nobody will come back for, and the host itself once it has nothing left.
fn watchLoop() void {
    while (true) {
        core.sleepMs(1000);
        const now = core.monoMs();
        var unclaimed: std.ArrayList([]u8) = .empty;
        defer {
            for (unclaimed.items) |id| core.gpa.free(id);
            unclaimed.deinit(core.gpa);
        }
        state_mutex.lock();
        const apps = clients.items.len;
        if (apps > 0) last_client = now;
        if (apps > 0) for (terms.items) |t| {
            t.mutex.lock();
            const since = @max(t.orphan_since, last_hello);
            const left = t.attached.items.len == 0 and !t.ended and now -| since > unclaimed_ms;
            t.mutex.unlock();
            if (left) unclaimed.append(core.gpa, core.gpa.dupe(u8, t.id) catch continue) catch {};
        };
        state_mutex.unlock();
        for (unclaimed.items) |id| pty.killId(id);
        if (apps == 0 and now -| last_client > abandoned_ms) {
            pty.killAll();
            core.sleepMs(2000);
            std.process.exit(0);
        }
        if (apps == 0 and pty.count() == 0 and now -| last_client > idle_exit_ms) std.process.exit(0);
    }
}

// ================================ the app's side ================================

/// The app's connection to the host.
pub const Link = struct {
    pipe: Pipe,
    next_tag: std.atomic.Value(u32) = .init(1),
    dead: std.atomic.Value(bool) = .init(false),
    replies_mutex: core.Mutex = .{},
    replies: std.AutoHashMapUnmanaged(u32, *Reply) = .empty,

    pub fn newTag(l: *Link) u32 {
        return l.next_tag.fetchAdd(1, .monotonic);
    }

    /// Asks the host to start a terminal under `tag`; false (and why in `fail`) when it did not.
    pub fn spawn(l: *Link, a: Allocator, tag: u32, id: []const u8, cmd: pty.CommandLine, cwd: []const u8, env: *const std.process.Environ.Map, cols: u16, rows: u16, fail: ?*core.Fail) bool {
        var vars: std.ArrayList([2][]const u8) = .empty;
        var it = env.iterator();
        while (it.next()) |e| vars.append(a, .{ e.key_ptr.*, e.value_ptr.* }) catch return false;
        const req: SpawnReq = .{ .tag = tag, .id = id, .app = cmd.app, .line = cmd.line, .cwd = cwd, .env = vars.items, .cols = cols, .rows = rows };
        const r = l.ask(a, tag, 'S', req, 20_000) orelse {
            if (fail) |f| f.msg = "no answer";
            return false;
        };
        const ans = core.fromJson(struct { ok: bool, @"error": []const u8 = "" }, a, r) catch return false;
        if (!ans.ok) if (fail) |f| {
            f.msg = ans.@"error";
        };
        return ans.ok;
    }

    /// Takes the terminal `id` back up under `tag`; false when it is not running there.
    pub fn attach(l: *Link, a: Allocator, tag: u32, id: []const u8, cols: u16, rows: u16) bool {
        const r = l.ask(a, tag, 'A', .{ .tag = tag, .id = id, .cols = cols, .rows = rows }, 10_000) orelse return false;
        const ans = core.fromJson(struct { ok: bool }, a, r) catch return false;
        return ans.ok;
    }

    /// The ids of the terminals running in the host.
    pub fn list(l: *Link, a: Allocator) []const []const u8 {
        const tag = l.newTag();
        const r = l.ask(a, tag, 'L', TagOnly{ .tag = tag }, 5_000) orelse return &.{};
        const ans = core.fromJson(struct { ids: []const []const u8 }, a, r) catch return &.{};
        return ans.ids;
    }

    /// Sends a request and waits for the reply with the same tag (its JSON, in `a`).
    fn ask(l: *Link, a: Allocator, tag: u32, kind: u8, req: anytype, timeout_ms: i64) ?[]const u8 {
        var reply: Reply = .{};
        l.replies_mutex.lock();
        l.replies.put(core.gpa, tag, &reply) catch {
            l.replies_mutex.unlock();
            return null;
        };
        l.replies_mutex.unlock();
        defer {
            l.replies_mutex.lock();
            _ = l.replies.remove(tag);
            l.replies_mutex.unlock();
            if (reply.json) |j| core.gpa.free(j);
        }
        if (l.dead.load(.acquire) or !l.pipe.sendJson(kind, req)) return null;
        reply.done.waitTimeout(core.io, .{ .duration = .{ .raw = .fromMilliseconds(timeout_ms), .clock = .awake } }) catch {};
        l.replies_mutex.lock();
        defer l.replies_mutex.unlock();
        const j = reply.json orelse return null;
        return a.dupe(u8, j) catch null;
    }

    /// Everything the host sends, until the pipe breaks.
    fn readLoop(l: *Link) void {
        while (true) {
            var arena: std.heap.ArenaAllocator = .init(core.gpa);
            defer arena.deinit();
            const f = l.pipe.readFrame(arena.allocator()) orelse break;
            switch (f.kind) {
                'd' => if (splitTag(f.payload)) |d| pty.remoteData(d.tag, d.rest),
                'x' => if (splitTag(f.payload)) |d| if (d.rest.len >= 4) pty.remoteExit(d.tag, std.mem.readInt(i32, d.rest[0..4], .little)),
                'h', 'r', 'l' => {
                    // hello has no tag: it answers tag 0
                    const tag = if (f.kind == 'h') 0 else (core.fromJson(TagOnly, arena.allocator(), f.payload) catch continue).tag;
                    l.replies_mutex.lock();
                    if (l.replies.get(tag)) |r| if (r.json == null) {
                        r.json = core.gpa.dupe(u8, f.payload) catch null;
                        r.done.set(core.io);
                    };
                    l.replies_mutex.unlock();
                },
                else => {},
            }
        }
        // the host is gone (it crashed or was ended): its terminals are too, as far as the page goes
        l.dead.store(true, .release);
        link_mutex.lock();
        if (current == l) current = null;
        link_mutex.unlock();
        pty.remoteExit(null, -1);
        l.replies_mutex.lock();
        var it = l.replies.valueIterator();
        while (it.next()) |r| r.*.done.set(core.io);
        l.replies_mutex.unlock();
        // (the Link itself is kept: a writer may still hold it; its handle closes with the app)
    }
};

const Reply = struct {
    done: std.Io.Event = .unset,
    /// owned by `core.gpa`
    json: ?[]u8 = null,
};

var link_mutex: core.Mutex = .{};
var current: ?*Link = null;
/// the last time the host could not be reached: not tried again for a few seconds
var failed_at: ?u64 = null;

/// The connection to the host, starting the host when it is not running.
pub fn connect(a: Allocator, fail: ?*core.Fail) ?*Link {
    return connectTo(a, true, fail);
}

/// The connection to the host if one is running (none is started).
pub fn connectExisting(a: Allocator) ?*Link {
    return connectTo(a, false, null);
}

fn connectTo(a: Allocator, start: bool, fail: ?*core.Fail) ?*Link {
    if (!core.is_windows) return null;
    link_mutex.lock();
    defer link_mutex.unlock();
    if (current) |l| if (!l.dead.load(.acquire)) return l;
    if (failed_at) |t| if (core.monoMs() -| t < 5000) return null;
    const l = open(a, start) catch |e| {
        if (start) failed_at = core.monoMs();
        if (fail) |f| f.msg = @errorName(e);
        return null;
    };
    failed_at = null;
    current = l;
    return l;
}

fn open(a: Allocator, start: bool) !*Link {
    const name = try pipeName(a);
    var h = openPipe(name);
    if (h == null) {
        if (!start) return error.NoHost;
        try launch(a);
        // the host makes its pipe within a few hundred ms
        var waited: u32 = 0;
        while (h == null and waited < 8000) : (waited += 100) {
            core.sleepMs(100);
            h = openPipe(name);
        }
    }
    const opened = h orelse return error.HostDidNotStart;
    var pipe = Pipe.init(opened) catch |e| {
        _ = c.CloseHandle(opened);
        return e;
    };
    const l = core.gpa.create(Link) catch |e| {
        pipe.close();
        return e;
    };
    l.* = .{ .pipe = pipe };
    const tok = core.readFileAlloc(a, try tokenPath(a), 256) catch {
        pipe.close();
        core.gpa.destroy(l);
        return error.NoHostToken;
    };
    const t = std.Thread.spawn(.{ .stack_size = 1 << 20 }, Link.readLoop, .{l}) catch |e| {
        pipe.close();
        core.gpa.destroy(l);
        return e;
    };
    t.detach();
    // the reader owns the Link from here on: on failure it is only marked dead
    if (l.ask(a, 0, 'H', .{ .token = std.mem.trim(u8, tok, " \r\n") }, 5000) == null) {
        l.dead.store(true, .release);
        _ = c.CancelIoEx(l.pipe.h, null);
        return error.HostRefused;
    }
    return l;
}

fn openPipe(name: [:0]const u16) ?c.HANDLE {
    const h = c.CreateFileW(name.ptr, c.GENERIC_READ | c.GENERIC_WRITE, 0, null, c.OPEN_EXISTING, c.FILE_FLAG_OVERLAPPED, null);
    if (h == c.INVALID_HANDLE_VALUE) {
        // every instance busy (another app is connecting this moment): a short wait for one
        if (c.GetLastError() == c.ERROR_PIPE_BUSY and c.WaitNamedPipeW(name.ptr, 2000) != 0)
            return openPipe(name);
        return null;
    }
    return h;
}

/// Starts the host: a copy of this executable (see `hostCopy`), detached from the app — no
/// console, its own process group, out of any job the app is in — so it outlives the app.
fn launch(a: Allocator) !void {
    const exe = try std.process.executablePathAlloc(core.io, a);
    const program = hostCopy(a, exe) catch exe;
    const line = try core.wide(a, try std.fmt.allocPrint(a, "\"{s}\" {s}", .{ program, arg }));
    const dir = try core.wide(a, std.fs.path.dirname(program) orelse ".");
    const app = try core.wide(a, program);
    var si = std.mem.zeroes(c.STARTUPINFOW);
    si.cb = @sizeOf(c.STARTUPINFOW);
    var pi = std.mem.zeroes(c.PROCESS_INFORMATION);
    const base: c.DWORD = c.DETACHED_PROCESS | c.CREATE_NEW_PROCESS_GROUP;
    if (c.CreateProcessW(app.ptr, line.ptr, null, null, 0, base | c.CREATE_BREAKAWAY_FROM_JOB, null, dir.ptr, &si, &pi) == 0) {
        // a job that does not allow leaving it: the host stays in it (and may end with the app)
        if (c.CreateProcessW(app.ptr, line.ptr, null, null, 0, base, null, dir.ptr, &si, &pi) == 0) return error.CannotStartHost;
    }
    _ = c.CloseHandle(pi.hThread);
    _ = c.CloseHandle(pi.hProcess);
}

/// `%LOCALAPPDATA%\<app>\pty-host\vibe-pty-host-<build>.exe`: the installer replaces the app's
/// executable (and ends every process running from it), which the host must survive. One copy per
/// build; older ones are deleted once no host runs from them.
fn hostCopy(a: Allocator, exe: []const u8) ![]u8 {
    const st = try std.Io.Dir.cwd().statFile(core.io, exe, .{});
    var h: std.hash.Fnv1a_64 = .init();
    h.update(@import("build_options").version);
    h.update(std.mem.asBytes(&st.size));
    const mtime: i64 = @intCast(st.mtime.toMilliseconds());
    h.update(std.mem.asBytes(&mtime));
    const dir = try std.fs.path.join(a, &.{ core.localDataDir(), core.host.win.identifier ++ (if (core.debug) ".dev" else ""), "pty-host" });
    try core.makePath(dir);
    const name = try std.fmt.allocPrint(a, "vibe-pty-host-{x:0>16}.exe", .{h.final()});
    const copy = try std.fs.path.join(a, &.{ dir, name });
    if (core.isFile(copy)) return copy;
    const tmp = try std.mem.concat(a, u8, &.{ copy, ".tmp" });
    if (c.CopyFileW((try core.wide(a, exe)).ptr, (try core.wide(a, tmp)).ptr, 0) == 0) return error.CopyFailed;
    if (c.MoveFileExW((try core.wide(a, tmp)).ptr, (try core.wide(a, copy)).ptr, c.MOVEFILE_REPLACE_EXISTING) == 0) return error.CopyFailed;
    // the copies of older builds (a running one cannot be deleted: it stays until its host ends)
    var d = std.Io.Dir.cwd().openDir(core.io, dir, .{ .iterate = true }) catch return copy;
    defer d.close(core.io);
    var it = d.iterate();
    while (it.next(core.io) catch null) |e| {
        if (std.mem.startsWith(u8, e.name, "vibe-pty-host-") and !std.mem.eql(u8, e.name, name)) d.deleteFile(core.io, e.name) catch {};
    }
    return copy;
}

/// Keystrokes for a terminal in the host; false when the host is gone.
pub fn write(tag: u32, data: []const u8) bool {
    const l = live() orelse return false;
    const tb = tagBytes(tag);
    return l.pipe.send('W', &.{ &tb, data });
}

pub fn resize(tag: u32, cols: u16, rows: u16) void {
    const l = live() orelse return;
    _ = l.pipe.sendJson('Z', .{ .tag = tag, .cols = cols, .rows = rows });
}

pub fn kill(tag: u32) void {
    const l = live() orelse return;
    _ = l.pipe.sendJson('K', TagOnly{ .tag = tag });
}

/// Quitting for good: every terminal in the host ends, also the ones this app did not pick up.
pub fn killAll() void {
    var arena: std.heap.ArenaAllocator = .init(core.gpa);
    defer arena.deinit();
    const l = connectExisting(arena.allocator()) orelse return;
    _ = l.pipe.send('Q', &.{});
}

/// The app is closing without ending its chats: the host keeps them for the next start.
pub fn disconnect() void {
    link_mutex.lock();
    defer link_mutex.unlock();
    const l = current orelse return;
    current = null;
    l.dead.store(true, .release);
    _ = c.CancelIoEx(l.pipe.h, null);
}

fn live() ?*Link {
    link_mutex.lock();
    defer link_mutex.unlock();
    const l = current orelse return null;
    return if (l.dead.load(.acquire)) null else l;
}

// ---------------- tests ----------------

const testing = std.testing;

test "frame tags" {
    const b = tagBytes(0x01020304);
    try testing.expectEqualSlices(u8, &.{ 4, 3, 2, 1 }, &b);
    const s = splitTag(&(b ++ "hi".*)).?;
    try testing.expectEqual(0x01020304, s.tag);
    try testing.expectEqualStrings("hi", s.rest);
    try testing.expect(splitTag("abc") == null);
}

test "the replay starts at a line" {
    var t: Term = .{ .id = @constCast("x") };
    defer t.ring.deinit(testing.allocator);
    try t.ring.appendSlice(testing.allocator, "short\r\n");
    try testing.expectEqualStrings("short\r\n", t.replay());
    t.ring.clearRetainingCapacity();
    try t.ring.appendNTimes(testing.allocator, 'a', ring_max);
    try t.ring.appendSlice(testing.allocator, "b\nlast line");
    try testing.expectEqualStrings("last line", t.replay());
}
