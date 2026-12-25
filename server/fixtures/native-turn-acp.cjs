const fs = require("node:fs");
const http = require("node:http");
const readline = require("node:readline");

const nativeSessionId = "native-1";
const journalFile = process.env.NATIVE_TURN_JOURNAL;
const rolloutFile = process.env.NATIVE_TURN_ROLLOUT;
const historyFile = process.env.NATIVE_TURN_HISTORY;
let activePrompt;
let currentNativeTurnId;
let steeringOutcome = "injected";
let rejectNextPrompt = false;
let nextPromptTurnId;

const journal = (entry) => fs.appendFileSync(journalFile, JSON.stringify(entry) + "\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const reply = (request, result) => send({ jsonrpc: "2.0", id: request.id, result });
const update = (value) =>
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: nativeSessionId, update: value },
  });
const event = (payload, recordType = "event_msg") => {
  fs.appendFileSync(
    rolloutFile,
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: recordType,
      payload,
    }) + "\n",
  );
  journal({ source: "rollout", ...payload });
};
const trace = (type, payload = {}, turnId = currentNativeTurnId) => {
  const directory = require("node:path").join(
    process.env.TRAECLI_ROLLOUT_TRACE_ROOT,
    "trace-fixture-native-1",
  );
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    require("node:path").join(directory, "manifest.json"),
    JSON.stringify({ schema_version: 1, root_thread_id: nativeSessionId }),
  );
  fs.appendFileSync(
    require("node:path").join(directory, "trace.jsonl"),
    JSON.stringify({
      schema_version: 1,
      wall_time_unix_ms: Date.now(),
      thread_id: nativeSessionId,
      trae_turn_id: turnId,
      payload: { type, ...payload },
    }) + "\n",
  );
};

// The control socket belongs to the test, never to the ACP provider. In
// particular, starting a scheduled turn does not send session/prompt over ACP.
const control = http.createServer(async (request, response) => {
  try {
    let body = "";
    for await (const chunk of request) body += chunk;
    const command = JSON.parse(body);
    switch (command.type) {
      case "start-native":
        currentNativeTurnId = command.turnId;
        event({ type: "task_started", turn_id: command.turnId });
        event({ turn_id: command.turnId, model: "alpha/high" }, "turn_context");
        event({}, "thread_settings_applied");
        // Native Cron has no top-level turn_id on the response_item payload;
        // its metadata identifies the owning turn and scheduler input kind.
        event(
          {
            type: "message",
            id: null,
            role: "user",
            content: [
              {
                type: "input_text",
                text: '<scheduled-task id="cron-test">Run the scheduled check</scheduled-task>',
              },
            ],
            internal_chat_message_metadata_passthrough: {
              turn_id: command.turnId,
              content_item_kinds: ["extension.task_input"],
            },
          },
          "response_item",
        );
        break;
      case "finish-native":
        event({
          type: command.terminal,
          turn_id: command.turnId,
          message: command.message,
          last_agent_message: command.message,
        });
        trace("trae_turn_ended", {}, command.turnId);
        break;
      case "start-notification":
        currentNativeTurnId = command.turnId;
        event({ type: "task_started", turn_id: command.turnId });
        event({ turn_id: command.turnId, model: "alpha" }, "turn_context");
        event(
          {
            type: "message",
            role: "developer",
            content: [
              {
                type: "input_text",
                text: "<task-notification><status>completed</status></task-notification>",
              },
            ],
          },
          "response_item",
        );
        trace("trae_turn_started");
        break;
      case "stream-message":
        update({
          sessionUpdate: command.sessionUpdate ?? "agent_message_chunk",
          messageId: command.messageId,
          content: { type: "text", text: command.text },
        });
        break;
      case "final-message":
      case "persist-message":
        event(
          {
            type: "message",
            role: "assistant",
            id: command.messageId,
            ...(command.phase === null ? {} : { phase: command.phase ?? "final_answer" }),
            content: [{ type: "output_text", text: command.text }],
          },
          "response_item",
        );
        if (command.type === "final-message")
          update({
            sessionUpdate: "agent_message_chunk",
            messageId: command.messageId,
            content: { type: "text", text: command.text },
          });
        trace("inference_started", { inference_call_id: command.messageId });
        event(
          {
            thread_id: nativeSessionId,
            turn_id: currentNativeTurnId,
            response_id: command.messageId,
            model: "alpha",
            usage: {
              input_tokens: command.inputTokens ?? 100,
              output_tokens: 10,
              cached_input_tokens: 50,
            },
            thread_token_usage: {
              input_tokens: command.inputTokens ?? 100,
              output_tokens: 10,
              cached_input_tokens: 50,
            },
          },
          "token_usage_record",
        );
        break;
      case "read-tool":
        event(
          {
            type: "function_call",
            call_id: command.callId,
            name: "Read",
            arguments: JSON.stringify({ file_path: command.path }),
          },
          "response_item",
        );
        update({
          sessionUpdate: "tool_call",
          toolCallId: command.callId,
          title: "Read file '" + command.path + "'",
          kind: "read",
          status: "in_progress",
          rawInput: { file_path: command.path },
        });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: command.callId,
          status: "completed",
          rawOutput: { turn_id: currentNativeTurnId },
        });
        trace("tool_call_started", { model_visible_call_id: command.callId });
        break;
      case "history":
        if (command.ageMs) {
          const records = fs
            .readFileSync(rolloutFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => {
              const record = JSON.parse(line);
              record.timestamp = new Date(
                Date.parse(record.timestamp) - command.ageMs,
              ).toISOString();
              return JSON.stringify(record);
            });
          fs.writeFileSync(rolloutFile, records.join("\n") + "\n");
        }
        fs.writeFileSync(historyFile, JSON.stringify(command.updates));
        break;
      case "updates":
        for (const value of command.updates) update(value);
        break;
      case "steering-outcome":
        steeringOutcome = command.outcome;
        break;
      case "busy-next-prompt":
        rejectNextPrompt = true;
        break;
      case "next-prompt-turn-id":
        nextPromptTurnId = command.turnId;
        break;
      case "settle-prompt": {
        if (!activePrompt) throw new Error("No ACP prompt is pending");
        const prompt = activePrompt;
        activePrompt = undefined;
        journal({ source: "acp-response", method: "session/prompt", id: prompt.id });
        reply(prompt, { stopReason: command.stopReason ?? "end_turn" });
        break;
      }
      default:
        throw new Error("Unknown native-turn fixture command: " + command.type);
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  } catch (error) {
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: error.message }));
  }
});

control.listen(0, "127.0.0.1", () => {
  fs.writeFileSync(
    process.env.NATIVE_TURN_CONTROL,
    JSON.stringify({
      url: "http://127.0.0.1:" + control.address().port,
    }),
  );
});

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  journal({ source: "acp", ...request });
  switch (request.method) {
    case "initialize":
      reply(request, {
        protocolVersion: request.params.protocolVersion,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
        _meta: { steering: { supported: true } },
      });
      break;
    case "session/new":
    case "session/load":
      if (request.method === "session/load" && fs.existsSync(historyFile))
        for (const value of JSON.parse(fs.readFileSync(historyFile, "utf8"))) update(value);
      reply(request, {
        sessionId: nativeSessionId,
        modes: null,
        models: {
          currentModelId: "alpha/high",
          availableModels: [{ modelId: "alpha/high", name: "Alpha" }],
        },
      });
      update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      break;
    case "session/list":
      reply(request, { sessions: [], nextCursor: null });
      break;
    case "session/prompt":
      if (rejectNextPrompt || activePrompt) {
        rejectNextPrompt = false;
        send({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32000, message: "Session is busy" },
        });
        break;
      }
      activePrompt = request;
      currentNativeTurnId = nextPromptTurnId ?? "sdk-" + request.id;
      nextPromptTurnId = undefined;
      event({ type: "task_started", turn_id: currentNativeTurnId });
      trace("trae_turn_started");
      event({
        type: "user_message",
        message: request.params.prompt.map((part) => part.text ?? "").join("\n"),
      });
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "SDK work is running" },
      });
      break;
    case "_session/steering":
      if (steeringOutcome === "injected") {
        // Steering adds an ordinary user input to the existing scheduled turn;
        // there is no new task_started and the turn's source must stay scheduled.
        event(
          {
            type: "message",
            id: null,
            role: "user",
            content: request.params.prompt.map((part) => ({ type: "input_text", text: part.text })),
            internal_chat_message_metadata_passthrough: {
              turn_id: currentNativeTurnId,
              content_item_kinds: ["user.text"],
            },
          },
          "response_item",
        );
      }
      journal({
        source: "acp-response",
        method: request.method,
        id: request.id,
        outcome: steeringOutcome,
      });
      reply(request, { outcome: steeringOutcome });
      break;
    case "session/cancel":
      // Cancellation acceptance is deliberately separate from the real native
      // turn_aborted and the original SDK prompt reply, both controlled above.
      if (request.id !== undefined) reply(request, {});
      break;
    case "session/close":
      if (activePrompt) {
        reply(activePrompt, { stopReason: "cancelled" });
        activePrompt = undefined;
      }
      reply(request, {});
      break;
    case "session/set_model":
    case "session/set_mode":
    case "session/set_config_option":
      reply(request, {});
      break;
    default:
      if (request.id !== undefined)
        send({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32601, message: "Unknown fixture ACP method" },
        });
  }
});

process.stdin.on("end", () => control.close());
