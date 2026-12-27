//! Several Codex (ChatGPT) accounts side by side: each one is a Codex home of its own (its
//! `auth.json`, its conversations), and a chat runs on one by getting it as `CODEX_HOME`. The
//! first account is the user's own Codex folder (`$CODEX_HOME`, else `~/.codex`); the ones added
//! here live in `<userData>/codex-accounts/<n>` and start with that folder's config.toml and
//! AGENTS.md, so they set Codex up the same way.

const std = @import("std");
const builtin = @import("builtin");
const core = @import("core.zig");
const ipc = @import("ipc.zig");
const Allocator = std.mem.Allocator;
const Dir = std.Io.Dir;
const Value = std.json.Value;

pub const commands = .{
    .{ "codex_accounts", codex_accounts },
    .{ "codex_account_add", codex_account_add },
    .{ "codex_account_remove", codex_account_remove },
};

/// (mirrors CodexAccount in src/shared/types.ts)
pub const Account = struct {
    /// "" = the user's own Codex folder; else the folder's name under codex-accounts
    id: []const u8,
    /// its Codex home (CODEX_HOME)
    home: []const u8,
    email: ?[]const u8 = null,
    /// "plus", "pro", "team"… or "api key"
    plan: ?[]const u8 = null,
    signedIn: bool = false,
};

/// tests: a folder of their own instead of the user's
var test_root: ?[]const u8 = null;

/// The user's own Codex folder: `$CODEX_HOME`, else `~/.codex`.
pub fn defaultHome(a: Allocator) ![]const u8 {
    if (builtin.is_test) if (test_root) |r| return std.fs.path.join(a, &.{ r, "default" });
    if (core.getenv("CODEX_HOME")) |h| if (h.len > 0) return a.dupe(u8, h);
    return std.fs.path.join(a, &.{ core.home(), ".codex" });
}

fn accountsDir(a: Allocator) ![]const u8 {
    if (builtin.is_test) if (test_root) |r| return std.fs.path.join(a, &.{ r, "accounts" });
    return core.dataPath(a, &.{"codex-accounts"});
}

/// An added account's name: digits only (nothing that leaves the folder).
fn validId(id: []const u8) bool {
    if (id.len == 0 or id.len > 9) return false;
    for (id) |ch| if (!std.ascii.isDigit(ch)) return false;
    return true;
}

/// The ids of the added accounts, in the order they were added.
fn addedIds(a: Allocator) ![]const []const u8 {
    var out: std.ArrayList([]const u8) = .empty;
    var dir = Dir.cwd().openDir(core.io, try accountsDir(a), .{ .iterate = true }) catch return out.items;
    defer dir.close(core.io);
    var it = dir.iterate();
    while (it.next(core.io) catch null) |e| {
        if (e.kind == .directory and validId(e.name)) try out.append(a, try a.dupe(u8, e.name));
    }
    std.mem.sort([]const u8, out.items, {}, struct {
        fn lt(_: void, x: []const u8, y: []const u8) bool {
            return (std.fmt.parseInt(u32, x, 10) catch 0) < (std.fmt.parseInt(u32, y, 10) catch 0);
        }
    }.lt);
    return out.items;
}

/// The Codex home a chat on account `id` runs with, or null for the user's own folder (and for an
/// account that is gone). Copies in the own folder's config.toml / AGENTS.md when it has none.
pub fn homeFor(a: Allocator, id: []const u8) ?[]const u8 {
    if (!validId(id)) return null;
    const home = std.fs.path.join(a, &.{ accountsDir(a) catch return null, id }) catch return null;
    if (!core.isDir(home)) return null;
    seed(a, home);
    return home;
}

/// The added account's home gets the files that set Codex up (not the login, not the chats).
fn seed(a: Allocator, home: []const u8) void {
    const from = defaultHome(a) catch return;
    for ([_][]const u8{ "config.toml", "AGENTS.md" }) |name| {
        const dst = std.fs.path.join(a, &.{ home, name }) catch continue;
        if (core.exists(dst)) continue;
        const bytes = core.readFileAlloc(a, std.fs.path.join(a, &.{ from, name }) catch continue, 4 << 20) catch continue;
        core.writeAtomic(dst, bytes) catch |e| std.log.warn("codex account: copying {s}: {s}", .{ name, @errorName(e) });
    }
}

fn str(v: ?Value) ?[]const u8 {
    const x = v orelse return null;
    return if (x == .string and x.string.len > 0) x.string else null;
}

fn field(v: ?Value, key: []const u8) ?Value {
    const x = v orelse return null;
    return if (x == .object) x.object.get(key) else null;
}

/// The claims of a JWT (its middle part), or null.
fn jwtClaims(a: Allocator, jwt: []const u8) ?Value {
    var parts = std.mem.splitScalar(u8, jwt, '.');
    _ = parts.next();
    const body = std.mem.trimEnd(u8, parts.next() orelse return null, "=");
    const dec = std.base64.url_safe_no_pad.Decoder;
    const out = a.alloc(u8, dec.calcSizeForSlice(body) catch return null) catch return null;
    dec.decode(out, body) catch return null;
    return std.json.parseFromSliceLeaky(Value, a, out, .{}) catch null;
}

/// Who is signed in, from Codex's `auth.json`: `{ OPENAI_API_KEY, tokens: { id_token… } }`.
fn readAuth(a: Allocator, acc: *Account, raw: []const u8) void {
    const auth = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch return;
    if (auth != .object) return;
    if (str(field(field(auth, "tokens"), "id_token"))) |jwt| {
        acc.signedIn = true;
        const claims = jwtClaims(a, jwt) orelse return;
        acc.email = str(field(claims, "email"));
        acc.plan = str(field(field(claims, "https://api.openai.com/auth"), "chatgpt_plan_type"));
    } else if (str(field(auth, "OPENAI_API_KEY")) != null) {
        acc.signedIn = true;
        acc.plan = "api key";
    }
}

fn account(a: Allocator, id: []const u8, home: []const u8) !Account {
    var acc: Account = .{ .id = id, .home = home };
    if (core.readFileAlloc(a, try std.fs.path.join(a, &.{ home, "auth.json" }), 1 << 20)) |raw| readAuth(a, &acc, raw) else |_| {}
    return acc;
}

/// Every account: the user's own Codex folder first, then the added ones.
pub fn list(a: Allocator) ![]Account {
    var out: std.ArrayList(Account) = .empty;
    try out.append(a, try account(a, "", try defaultHome(a)));
    const dir = try accountsDir(a);
    for (try addedIds(a)) |id| try out.append(a, try account(a, id, try std.fs.path.join(a, &.{ dir, id })));
    return out.items;
}

fn codex_accounts(c: *ipc.Call) ![]Account {
    return list(c.arena);
}

/// A new, empty account (the page then runs `codex login` in it).
fn codex_account_add(c: *ipc.Call) !Account {
    const a = c.arena;
    var next: u32 = 2;
    for (try addedIds(a)) |id| next = @max(next, (std.fmt.parseInt(u32, id, 10) catch 0) + 1);
    const id = try std.fmt.allocPrint(a, "{d}", .{next});
    const home = try std.fs.path.join(a, &.{ try accountsDir(a), id });
    try core.makePath(home);
    seed(a, home);
    return account(a, id, home);
}

/// Forgets an added account: its login and its chats go with its folder.
fn codex_account_remove(c: *ipc.Call, args: struct { id: []const u8 }) !void {
    if (!validId(args.id)) return c.fail("not an added Codex account: {s}", .{args.id});
    try Dir.cwd().deleteTree(core.io, try std.fs.path.join(c.arena, &.{ try accountsDir(c.arena), args.id }));
}

// ---------------- tests ----------------

const testing = std.testing;

test "Codex accounts: the own folder, then the added ones with who is signed in" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const root = try std.fs.path.join(a, &.{ core.tempDir(), try std.fmt.allocPrint(a, "vibe-codexacc-{d}", .{core.nowMs()}) });
    test_root = root;
    defer {
        test_root = null;
        Dir.cwd().deleteTree(core.io, root) catch {};
    }
    const own = try defaultHome(a);
    try core.writeFile(try std.fs.path.join(a, &.{ own, "config.toml" }), "model = \"gpt-5\"\n");
    // a JWT whose claims are {"email":"b@x.io","https://api.openai.com/auth":{"chatgpt_plan_type":"plus"}}
    const claims = "{\"email\":\"b@x.io\",\"https://api.openai.com/auth\":{\"chatgpt_plan_type\":\"plus\"}}";
    const enc = std.base64.url_safe_no_pad.Encoder;
    const body = try a.alloc(u8, enc.calcSize(claims.len));
    _ = enc.encode(body, claims);
    try core.writeFile(try std.fs.path.join(a, &.{ own, "auth.json" }), try std.fmt.allocPrint(a, "{{\"OPENAI_API_KEY\":null,\"tokens\":{{\"id_token\":\"h.{s}.s\"}}}}", .{body}));

    var got = try list(a);
    try testing.expectEqual(1, got.len);
    try testing.expectEqualStrings("b@x.io", got[0].email.?);
    try testing.expectEqualStrings("plus", got[0].plan.?);

    // added: empty until signed in, with the own folder's config
    try core.makePath(try std.fs.path.join(a, &.{ try accountsDir(a), "2" }));
    try core.makePath(try std.fs.path.join(a, &.{ try accountsDir(a), "10" }));
    try core.makePath(try std.fs.path.join(a, &.{ try accountsDir(a), "x" }));
    const home = homeFor(a, "2").?;
    try testing.expectEqualStrings("model = \"gpt-5\"\n", try core.readFileAlloc(a, try std.fs.path.join(a, &.{ home, "config.toml" }), 1024));
    try core.writeFile(try std.fs.path.join(a, &.{ home, "auth.json" }), "{\"OPENAI_API_KEY\":\"sk-1\"}");
    got = try list(a);
    try testing.expectEqual(3, got.len);
    try testing.expectEqualStrings("2", got[1].id);
    try testing.expect(got[1].signedIn and got[1].email == null);
    try testing.expectEqualStrings("api key", got[1].plan.?);
    try testing.expectEqualStrings("10", got[2].id);
    try testing.expect(!got[2].signedIn);

    // nothing outside the accounts folder
    try testing.expect(homeFor(a, "") == null);
    try testing.expect(homeFor(a, "..") == null);
    try testing.expect(homeFor(a, "7") == null);
}
