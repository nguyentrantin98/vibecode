//! vibe-chats: Claude in one chat starts, prompts, waits on and reads the other chats (Claude Code,
//! Codex, Gemini…) open in VIBE CODE — one agent hands work to another, like herdr's agent CLI.
//!
//! The page owns the chats, so a call is relayed to it: `chats:request` goes out, `chats_reply`
//! brings the answer back (the same way office.zig relays the vibe-office tools).

const std = @import("std");
const core = @import("core.zig");
const ipc = @import("ipc.zig");
const Allocator = std.mem.Allocator;

pub const commands = .{
    .{ "chats_reply", chats_reply },
};

pub const INSTRUCTIONS: []const u8 = "Work with the other chats open in VIBE CODE (the app this chat runs in): each chat is a coding agent (Claude Code, Codex, Gemini, Grok, Qwen, Copilot, OpenCode) running in a project folder, side by side with this one. " ++
    "Use these tools when the user asks you to hand work to another agent or chat, run several agents in parallel, get a second opinion or a review from another model, or check on / answer / stop another chat. " ++
    "chat_list shows every chat with its status: working, idle (finished, waiting for a new message), needs-you (stopped on a numbered question: answer it with chat_keys), starting, exited. " ++
    "To delegate: chat_start (a new chat, with its first message; `worktree` gives it its own git worktree on a new branch so it does not edit the same files as you), then chat_wait, then read what it did (chat_wait returns its last answer). " ++
    "chat_send sends a follow-up message to a chat. A chat is named by its id or its title. " ++
    "Several Codex accounts may be signed in (chat_list lists them and how many chats each runs): new Codex chats spread over them on their own, so several Codex chats can work in parallel without one account's usage limit stopping them all; when a Codex chat hits its account's usage limit, start the task again in a new Codex chat (it goes on another account). " ++
    "Do not send messages to, answer questions of, or close chats the user is working in unless they asked you to; chat_close only closes chats you started. " ++
    "A wait has a timeout: when it runs out the other chat is still working — call chat_wait again; do not send the message again.";

const tools_json =
    \\[
    \\  {
    \\    "name": "chat_list",
    \\    "description": "The chats open in VIBE CODE: id, title, agent (and Codex account), project folder, status (working · idle · needs-you · starting · exited), and which one is you and which ones you started. Then the Codex accounts, with how many chats each runs.",
    \\    "inputSchema": { "type": "object", "properties": {} }
    \\  },
    \\  {
    \\    "name": "chat_start",
    \\    "description": "Open a new chat (it appears as a column next to the others, without taking the user's focus) and send it its first message. Returns its id. With `wait: true` it also waits until that first turn has ended and returns the answer.",
    \\    "inputSchema": {
    \\      "type": "object",
    \\      "properties": {
    \\        "prompt": { "type": "string", "description": "first message: the whole task, with everything the other agent needs to know (it does not see this conversation)" },
    \\        "agent": { "type": "string", "enum": ["claude", "codex", "gemini", "grok", "qwen", "copilot", "opencode"], "description": "default: claude" },
    \\        "account": { "type": "string", "description": "Codex only: the Codex account to run on (its email or id, as chat_list shows). Default: the signed-in account running the fewest Codex chats, skipping any that hit its usage limit" },
    \\        "title": { "type": "string", "description": "short name for the chat, e.g. \"reviewer\" (used to address it later)" },
    \\        "cwd": { "type": "string", "description": "project folder (default: this chat's folder)" },
    \\        "worktree": { "type": "string", "description": "a new branch name: the chat works in a new git worktree of the project on that branch (the folder is made next to the other worktrees of the repo)" },
    \\        "wait": { "type": "boolean" },
    \\        "timeout": { "type": "number", "description": "seconds to wait (default 300, at most 600)" }
    \\      },
    \\      "required": ["prompt"]
    \\    }
    \\  },
    \\  {
    \\    "name": "chat_send",
    \\    "description": "Send a message to a chat (as if typed in its box and sent). With `wait: true`, waits until that turn has ended and returns the answer.",
    \\    "inputSchema": {
    \\      "type": "object",
    \\      "properties": {
    \\        "chat": { "type": "string", "description": "id or title" },
    \\        "text": { "type": "string" },
    \\        "wait": { "type": "boolean" },
    \\        "timeout": { "type": "number", "description": "seconds to wait (default 300, at most 600)" }
    \\      },
    \\      "required": ["chat", "text"]
    \\    }
    \\  },
    \\  {
    \\    "name": "chat_wait",
    \\    "description": "Wait until a chat stops working: its turn ended (idle) or it stopped on a question (needs-you). Returns the status and its last answer (or, while it asks, the question on its screen).",
    \\    "inputSchema": {
    \\      "type": "object",
    \\      "properties": {
    \\        "chat": { "type": "string", "description": "id or title" },
    \\        "timeout": { "type": "number", "description": "seconds (default 300, at most 600)" }
    \\      },
    \\      "required": ["chat"]
    \\    }
    \\  },
    \\  {
    \\    "name": "chat_read",
    \\    "description": "Read a chat now: `screen` is its terminal as the user sees it (any agent); `transcript` is the end of the conversation (Claude Code chats): messages, and the tools it ran.",
    \\    "inputSchema": {
    \\      "type": "object",
    \\      "properties": {
    \\        "chat": { "type": "string", "description": "id or title" },
    \\        "source": { "type": "string", "enum": ["screen", "transcript"], "description": "default: transcript for Claude Code chats, screen for the others" },
    \\        "items": { "type": "number", "description": "transcript: how many of the last items (default 20)" }
    \\      },
    \\      "required": ["chat"]
    \\    }
    \\  },
    \\  {
    \\    "name": "chat_keys",
    \\    "description": "Press keys in a chat: answer its numbered question (\"1\", \"2\"…, then \"enter\" if it does not take a digit alone), stop it (\"esc\"), or move in a menu. Space-separated: esc, enter, tab, shift+tab, up, down, left, right, ctrl+c, backspace, or digits / letters.",
    \\    "inputSchema": {
    \\      "type": "object",
    \\      "properties": { "chat": { "type": "string", "description": "id or title" }, "keys": { "type": "string" } },
    \\      "required": ["chat", "keys"]
    \\    }
    \\  },
    \\  {
    \\    "name": "chat_close",
    \\    "description": "Close a chat you started (its agent stops; a Claude Code conversation stays in the history).",
    \\    "inputSchema": {
    \\      "type": "object",
    \\      "properties": { "chat": { "type": "string", "description": "id or title" } },
    \\      "required": ["chat"]
    \\    }
    \\  }
    \\]
;

const TOOLS = [_][]const u8{ "chat_list", "chat_start", "chat_send", "chat_wait", "chat_read", "chat_keys", "chat_close" };

/// The JSON text of the tools array.
pub fn tools(a: Allocator) ![]const u8 {
    _ = a;
    return tools_json;
}

const Request = struct {
    id: u64,
    /// the chat whose Claude calls
    chat: []const u8,
    tool: []const u8,
    /// JSON text
    args: []const u8,

    pub fn jsonStringify(r: Request, w: anytype) !void {
        try w.beginObject();
        try w.objectField("id");
        try w.write(r.id);
        try w.objectField("chat");
        try w.write(r.chat);
        try w.objectField("tool");
        try w.write(r.tool);
        try w.objectField("args");
        try w.beginWriteRaw();
        try w.writer.writeAll(r.args);
        w.endWriteRaw();
        try w.endObject();
    }
};

/// Where the page's answer to one call lands; `done` wakes the caller.
const Answer = struct {
    done: std.Io.Event = .unset,
    ok: bool = false,
    /// owned by `core.gpa`; null until the page answers
    text: ?[]u8 = null,
};

var next_id: std.atomic.Value(u64) = .init(1);
var mutex: core.Mutex = .{};
var waiting: std.AutoHashMapUnmanaged(u64, *Answer) = .empty;

fn chats_reply(_: *ipc.Call, a: struct { id: u64, ok: bool, text: []const u8 }) !void {
    mutex.lock();
    defer mutex.unlock();
    if (waiting.fetchRemove(a.id)) |kv| {
        const answer = kv.value;
        answer.text = try core.gpa.dupe(u8, a.text);
        answer.ok = a.ok;
        // the caller cannot leave before it takes `mutex`, which is still held here
        answer.done.set(core.io);
    }
}

/// Seconds a call may take on the page: the wait it asks for (at most 600 s), and a margin.
fn patience(args: std.json.Value) i64 {
    const asked: f64 = if (args == .object) switch (args.object.get("timeout") orelse .null) {
        .integer => |n| @floatFromInt(n),
        .float => |f| f,
        else => 300,
    } else 300;
    return @as(i64, @intFromFloat(std.math.clamp(asked, 1, 600))) + 60;
}

/// Hands one call from `chat`'s Claude to the page and waits for its answer.
pub fn callTool(a: Allocator, chat: []const u8, name: []const u8, args: std.json.Value, fail: *core.Fail) anyerror![]const u8 {
    const tool = for (TOOLS) |t| {
        if (std.mem.eql(u8, t, name)) break t;
    } else return fail.set(a, "unknown tool {s}", .{name});
    var answer: Answer = .{};
    const req: Request = .{ .id = next_id.fetchAdd(1, .monotonic), .chat = chat, .tool = tool, .args = try core.toJson(a, args) };
    {
        mutex.lock();
        defer mutex.unlock();
        try waiting.put(core.gpa, req.id, &answer);
    }
    core.emit("chats:request", .{req});
    answer.done.waitTimeout(core.io, .{ .duration = .{ .raw = .fromSeconds(patience(args)), .clock = .awake } }) catch {};
    mutex.lock();
    _ = waiting.remove(req.id);
    mutex.unlock();
    const text = answer.text orelse return fail.set(a, "VIBE CODE did not answer (is its window open?)", .{});
    defer core.gpa.free(text);
    if (!answer.ok) return fail.set(a, "{s}", .{text});
    return a.dupe(u8, text);
}

// ---------------- tests ----------------

const testing = std.testing;

test "every listed tool is accepted" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const listed = try std.json.parseFromSliceLeaky(std.json.Value, a, try tools(a), .{});
    try testing.expectEqual(TOOLS.len, listed.array.items.len);
    for (listed.array.items, TOOLS) |t, name| try testing.expectEqualStrings(name, t.object.get("name").?.string);
}

test "a wait asks for its timeout plus a margin, within bounds" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const parse = struct {
        fn f(al: Allocator, s: []const u8) !std.json.Value {
            return std.json.parseFromSliceLeaky(std.json.Value, al, s, .{});
        }
    }.f;
    try testing.expectEqual(360, patience(try parse(a, "{}")));
    try testing.expectEqual(90, patience(try parse(a, "{\"timeout\":30}")));
    try testing.expectEqual(660, patience(try parse(a, "{\"timeout\":5000.5}")));
}
