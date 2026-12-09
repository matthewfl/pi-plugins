import test from "node:test";
import assert from "node:assert/strict";
import { fixture, child } from "./helpers.mjs";
import {
  loadSwarmDashboard,
  loadSwarmChannelDetails,
  channelMessageQuery,
} from "../dashboard.ts";

test("production channel data supplies real counts/recent messages and keeps name filtering separate from explicit content search", async (t) => {
  const { root } = await fixture(t);
  const peer = await child(root);
  await root.subscribe({
    name: "parser-room",
    subscribe: true,
    description: "Parser review",
  });
  await root.send(
    { channel: "parser-room", content: "alpha report from parser" },
    "alpha",
  );
  await root.send({ channel: "parser-room", content: "beta report" }, "beta");
  await root.send(
    {
      dm_recipient: peer.actor,
      content: "private report is not a channel post",
    },
    "private",
  );
  const before = (await root.state()).channels;
  const snapshot = await loadSwarmDashboard(root);
  const room = snapshot.channels.find((c) => c.name === "parser-room");
  assert.equal(room.message_count, 2);
  assert.equal(
    snapshot.channels.find((c) => c.name === "general").message_count,
    0,
  );
  assert.deepEqual(
    room.recent_messages.map((m) => m.content),
    ["alpha report from parser", "beta report"],
  );
  assert(
    room.recent_messages.every(
      (m) =>
        m.sender_agent_id === root.actor && m.sender_name_at_send === "root",
    ),
  );
  const nameFiltered = await loadSwarmChannelDetails(
    root,
    "parser-room",
    "parser-room",
  );
  assert.equal(
    nameFiltered.messages.length,
    2,
    "channel name is not a content filter",
  );
  const textFiltered = await loadSwarmChannelDetails(
    root,
    "parser-room",
    "msg:alpha",
  );
  assert.deepEqual(
    textFiltered.messages.map((m) => m.content),
    ["alpha report from parser"],
  );
  const searched = await loadSwarmDashboard(root, {
    channelQuery: "msg:alpha",
  });
  const hit = searched.channels.find((c) => c.name === "parser-room");
  assert(hit.search_match);
  assert.equal(hit.message_count, 2);
  assert.deepEqual(
    hit.recent_messages.map((m) => m.content),
    ["alpha report from parser"],
  );
  assert.equal(channelMessageQuery("parser-room"), "");
  assert.equal(channelMessageQuery("MSG: alpha"), "alpha");
  assert.deepEqual(
    (await root.state()).channels,
    before,
    "read adapter leaves metadata/subscriptions intact",
  );
});

test("channel previews show latest chronological posts while full history remains paginated", async (t) => {
  const { root } = await fixture(t);
  for (let i = 0; i < 5; i++)
    await root.send({ channel: "general", content: `post ${i}` }, `post-${i}`);
  const summary = (await loadSwarmDashboard(root)).channels.find(
    (c) => c.name === "general",
  );
  assert.equal(summary.message_count, 5);
  assert.deepEqual(
    summary.recent_messages.map((m) => m.content),
    ["post 2", "post 3", "post 4"],
  );
  const history = await loadSwarmChannelDetails(root, "general", "general");
  assert.equal(history.messages.length, 5);
  const first = await root.readChannel({ name: "general", limit: 3 });
  const next = await loadSwarmChannelDetails(
    root,
    "general",
    "",
    first.next_cursor,
  );
  assert.deepEqual(
    next.messages.map((m) => m.content),
    ["post 3", "post 4"],
  );
});
