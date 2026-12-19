/**
 * Two-Inbox linked-machine integration test for `plannotator guide share --inbox-message`
 * (`AGENTS.md` one-experience rule; `docs/agent-guides/inbox-machines.md`).
 *
 * Tests both directions (A→B and B→A) across two live scratch Inboxes linked
 * with `PLANNOTATOR_TEST_SAME_COMPUTER=1`, plus offline peer, older peer
 * omitting `thread_id` (both `/messages/:id/thread?machines=1` fallback and
 * explicit refusal when unavailable), missing guide, wrong machine,
 * contradictory `--thread`, mismatched `guide.sha256`, earlier-round `:::note`
 * relocation & missing-earlier-snapshot warning, and `customInstructions`
 * stripping.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { decompress } from "@plannotator/shared/compress";
import { decrypt } from "@plannotator/shared/crypto";
import { parseGuideSnapshot } from "@plannotator/shared/guide-format";
import { FIXTURE_PATCH_TS_JSON } from "@plannotator/shared/guide-format-fixtures";
import { INBOX_AGENT_READER, INBOX_AGENT_READER_HEADER } from "@plannotator/shared/inbox/agent-pairing";
import type { TailscaleRunner } from "@plannotator/shared/tailscale";
import { NO_BROWSER } from "../../../tests/helpers/no-browser";
import { waitFor } from "../../../tests/helpers/inbox-world";
import { startInboxServer, type InboxServer } from "../inbox";
import { runGuideCli } from "./guide-cli";
import type { InboxGuideRouteFetch } from "./inbox-guide-share";

type Json = Record<string, any>;

function scriptedTailscale(): TailscaleRunner {
  const serve = new Map<number, string>();
  return (args) => {
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (args[1] === "status") {
      if (serve.size === 0) return ok("{}");
      const TCP = Object.fromEntries([...serve.keys()].map((p) => [String(p), { HTTPS: true }]));
      const Web = Object.fromEntries([...serve].map(([p, proxy]) => [`studio.tail0000.ts.net:${p}`, { Handlers: { "/": { Proxy: proxy } } }]));
      return ok(JSON.stringify({ TCP, Web }));
    }
    const httpsPort = Number(/--https=(\d+)/.exec(args.join(" "))![1]);
    if (args.includes("off")) {
      serve.delete(httpsPort);
      return ok();
    }
    serve.set(httpsPort, args.at(-1)!);
    return ok(`Available within your tailnet:\n\nhttps://studio.tail0000.ts.net:${httpsPort}/\n|-- proxy ${args.at(-1)}\n`);
  };
}

const PATCH_R1 = [
  "diff --git a/src/auth.ts b/src/auth.ts",
  "index 1111111..2222222 100644",
  "--- a/src/auth.ts",
  "+++ b/src/auth.ts",
  "@@ -1,3 +1,5 @@",
  " export function refresh(token: string) {",
  "-  return token;",
  "+  if (!token) throw new Error(\"missing token\");",
  "+  const html = '</script><!--';",
  "+  return token + \"!\";",
  " }",
  "diff --git a/package.json b/package.json",
  "index 3333333..4444444 100644",
  "--- a/package.json",
  "+++ b/package.json",
  "@@ -1,3 +1,4 @@",
  " {",
  "-  \"name\": \"demo\"",
  "+  \"name\": \"demo\",",
  "+  \"version\": \"1.0.1\"",
  " }",
  "",
].join("\n");

const PATCH_R2 = [
  "diff --git a/src/auth.ts b/src/auth.ts",
  "index 1111111..3333333 100644",
  "--- a/src/auth.ts",
  "+++ b/src/auth.ts",
  "@@ -1,3 +1,6 @@",
  "+// header comment added in round 2",
  " export function refresh(token: string) {",
  "-  return token;",
  "+  if (!token) throw new Error(\"missing token\");",
  "+  const html = '</script><!--';",
  "+  return token + \"!\";",
  " }",
  "diff --git a/package.json b/package.json",
  "index 3333333..4444444 100644",
  "--- a/package.json",
  "+++ b/package.json",
  "@@ -1,3 +1,4 @@",
  " {",
  "-  \"name\": \"demo\"",
  "+  \"name\": \"demo\",",
  "+  \"version\": \"1.0.1\"",
  " }",
  "",
].join("\n");

const GUIDE_BODY = {
  title: "Auth token refresh",
  intent: "Harden the refresh path.",
  sections: [
    {
      title: "Guard",
      overview: "Rejects missing token.",
      diffs: [{ file: "src/auth.ts", summary: "Adds guard.", notes: [{ lineStart: 2, lineEnd: 4, text: "Author guide note." }] }],
    },
    {
      title: "Housekeeping",
      overview: "Version bump.",
      diffs: [{ file: "package.json", summary: "1.0.1" }],
    },
  ],
};

function routeFetchFor(port: number): InboxGuideRouteFetch {
  return (path, init = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? "GET",
      headers: {
        [INBOX_AGENT_READER_HEADER]: INBOX_AGENT_READER,
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
}

describe("plannotator guide share --inbox-message across two linked Inboxes", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  const envWas = {
    sandbox: process.env.PLANNOTATOR_TEST_SANDBOX,
    home: process.env.HOME,
    dataDir: process.env.PLANNOTATOR_DATA_DIR,
    sameComputer: process.env.PLANNOTATOR_TEST_SAME_COMPUTER,
    browser: process.env.PLANNOTATOR_BROWSER,
    relay: process.env.PLANNOTATOR_RELAY_URL,
  };
  let root = "";

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-guide-share-linked-")));
    dirs.push(root);
    process.env.PLANNOTATOR_TEST_SANDBOX = root;
    process.env.PLANNOTATOR_TEST_SAME_COMPUTER = "1";
    process.env.PLANNOTATOR_BROWSER = NO_BROWSER;
    process.env.PLANNOTATOR_RELAY_URL = "http://127.0.0.1:9";
    process.env.HOME = join(root, "home");
    mkdirSync(process.env.HOME, { recursive: true });
  });

  afterAll(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => {});
    for (const [k, v] of [
      ["PLANNOTATOR_TEST_SANDBOX", envWas.sandbox],
      ["HOME", envWas.home],
      ["PLANNOTATOR_DATA_DIR", envWas.dataDir],
      ["PLANNOTATOR_TEST_SAME_COMPUTER", envWas.sameComputer],
      ["PLANNOTATOR_BROWSER", envWas.browser],
      ["PLANNOTATOR_RELAY_URL", envWas.relay],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  const makeDataDir = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ inboxCodeReview: true }));
    return dir;
  };

  const at = (port: number) => `http://127.0.0.1:${port}`;

  async function submitReview(server: InboxServer, session: string, patch: string, replyTo?: string) {
    const client = new Client({ name: `test-${session}`, version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${at(server.port)}/mcp`)));
    clients.push(client);
    const project = join(root, `proj-${session}`);
    mkdirSync(project, { recursive: true });
    const res = await client.callTool({
      name: "submit_guide",
      arguments: {
        project_path: project,
        agent_session: session,
        agent_host: "claude-code",
        review: true,
        guide: GUIDE_BODY,
        patch,
        ...(replyTo ? { reply_to: replyTo } : {}),
      },
    });
    if (res.isError) throw new Error(JSON.stringify(res.content));
    expect(res.isError).toBeFalsy();
    return { client, ...(res.structuredContent as { message_id: string; thread_id: string }), projectPath: project };
  }

  test("shares linked Inbox guides in both directions (A→B and B→A), relocates earlier-round :::notes, and guards failure modes", async () => {
    const dirA = makeDataDir("machine-a");
    const dirB = makeDataDir("machine-b");
    const cliDataDir = join(root, "cli-data");
    mkdirSync(cliDataDir, { recursive: true });

    const SELF = "https://guides.nartchome.workers.dev";
    const TOKEN = "linked-selfhost-token";
    writeFileSync(
      join(cliDataDir, "config.json"),
      JSON.stringify({ inboxCodeReview: true, guideShareStrictSelfHost: true, guideShareUrl: SELF, guideShareTokens: { [SELF]: TOKEN } }),
    );
    process.env.PLANNOTATOR_DATA_DIR = cliDataDir;

    const serverA = await startInboxServer({ dataDir: dirA, binaryPath: null, phones: false, tailscale: scriptedTailscale() });
    let serverB = await startInboxServer({ dataDir: dirB, binaryPath: null, phones: false, tailscale: scriptedTailscale() });

    try {
      // Link A <-> B both ways on localhost.
      const offerB = (await (await fetch(`${at(serverB.port)}/api/inbox/machines/offer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as Json;
      const linkRes = await fetch(`${at(serverA.port)}/api/inbox/machines/link`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ link: offerB.link, address: at(serverB.port), back: at(serverA.port) }),
      });
      expect(linkRes.status).toBe(201);

      const idB = (JSON.parse(readFileSync(join(dirA, "inbox", "machines.json"), "utf8")) as Json).links[0].id as string;
      const idA = (JSON.parse(readFileSync(join(dirB, "inbox", "machines.json"), "utf8")) as Json).links[0].id as string;

      // Wait until both sides report the peer online.
      await waitFor("both linked peers online", async () => {
        const listA = (await (await fetch(`${at(serverA.port)}/api/inbox/threads?machines=1`)).json()) as Json;
        const listB = (await (await fetch(`${at(serverB.port)}/api/inbox/threads?machines=1`)).json()) as Json;
        return listA.machines?.some((m: Json) => m.id === idB && m.state === "online") &&
          listB.machines?.some((m: Json) => m.id === idA && m.state === "online");
      }, 10_000);

      // Submit a 2-round review on B with an earlier-round :::note that relocates onto round 2!
      const r1OnB = await submitReview(serverB, "sess-b-1", PATCH_R1);
      const noteOnB = await r1OnB.client.callTool({
        name: "send_message",
        arguments: {
          project_path: r1OnB.projectPath,
          agent_session: "sess-b-1",
          agent_host: "claude-code",
          reply_to: r1OnB.message_id,
          body: "Follow-up note on round 1.\n\n:::note src/auth.ts#L2-L4\nRelocated note from round 1.\n:::",
        },
      });
      if (noteOnB.isError) throw new Error(JSON.stringify(noteOnB.content));
      expect(noteOnB.isError).toBeFalsy();
      const r2OnB = await submitReview(serverB, "sess-b-2", PATCH_R2, r1OnB.message_id);

      // Submit a review on A as well (for B→A direction).
      const r1OnA = await submitReview(serverA, "sess-a-1", PATCH_R1);

      // Wait until merged lists see both remote threads so /messages/:id/thread?machines=1 knows them.
      await waitFor("remote review message visible via lookup", async () => {
        const res = await fetch(`${at(serverA.port)}/api/inbox/messages/${r2OnB.message_id}/thread?machines=1`);
        return res.status === 200;
      }, 10_000);

      const uploads: Array<{ data: string }> = [];
      let shareSeq = 0;
      const shareFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "HEAD" && url.startsWith(`${SELF}/v1/`)) return new Response(null, { status: 200 });
        if (method === "POST" && url === `${SELF}/api/g`) {
          const body = JSON.parse(String(init?.body)) as { data: string };
          uploads.push(body);
          const id = `LinkedId${String(++shareSeq).padStart(14, "0")}`;
          return Response.json({ id, url: `${SELF}/g/${id}`, deleteToken: `del-${shareSeq}` }, { status: 201 });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      // Direction 1 (A → B): CLI running against Inbox A shares B's round-2 guide with relocated round-1 :::note.
      const shareAtoB = await runGuideCli(
        ["share", "--inbox-message", r2OnB.message_id, "--machine", idB, "--json"],
        {},
        root,
        { fetch: shareFetch, inboxFetch: routeFetchFor(serverA.port) },
      );
      expect(shareAtoB.code).toBe(0);
      const outAtoB = JSON.parse(shareAtoB.stdout!) as { url: string };
      const keyAtoB = new URLSearchParams(new URL(outAtoB.url).hash.slice(1)).get("key")!;
      const snapAtoB = parseGuideSnapshot(await decompress(await decrypt(uploads[0]!.data, keyAtoB)));
      expect(snapAtoB.ok).toBe(true);
      if (!snapAtoB.ok) return;
      expect(snapAtoB.value.version).toBe(6);
      // Round-1 lines 2..4 shifted down by +1 due to added header comment in round 2!
      expect(snapAtoB.value.threadNotes).toEqual([
        { file: "src/auth.ts", side: "new", lineStart: 3, lineEnd: 5, text: "Relocated note from round 1.", agent: "Claude Code" },
      ]);

      // Direction 2 (B → A): CLI running against Inbox B shares A's review guide.
      const shareBtoA = await runGuideCli(
        ["share", "--inbox-message", r1OnA.message_id, "--machine", idA, "--json"],
        {},
        root,
        { fetch: shareFetch, inboxFetch: routeFetchFor(serverB.port) },
      );
      expect(shareBtoA.code).toBe(0);
      const outBtoA = JSON.parse(shareBtoA.stdout!) as { url: string };
      const keyBtoA = new URLSearchParams(new URL(outBtoA.url).hash.slice(1)).get("key")!;
      const snapBtoA = parseGuideSnapshot(await decompress(await decrypt(uploads[1]!.data, keyBtoA)));
      expect(snapBtoA.ok).toBe(true);
      if (snapBtoA.ok) expect(snapBtoA.value.version).toBe(4);

      // Older peer omitting `thread_id`: resolves via /messages/:id/thread?machines=1 fallback.
      const baseFetchA = routeFetchFor(serverA.port);
      const olderPeerFetch: InboxGuideRouteFetch = async (path, init) => {
        const res = await baseFetchA(path, init);
        if (path.endsWith(`/messages/${r2OnB.message_id}/guide`) && res.status === 200) {
          const text = await res.text();
          // Strip `"thread_id":"...",` while keeping raw `"snapshot":...` verbatim!
          const stripped = text.replace(/"thread_id":"[^"]*",/, "");
          return new Response(stripped, { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return res;
      };
      const olderPeerOk = await runGuideCli(
        ["share", "--inbox-message", r2OnB.message_id, "--machine", idB],
        {},
        root,
        { fetch: shareFetch, inboxFetch: olderPeerFetch },
      );
      expect(olderPeerOk.code).toBe(0);

      // Older peer omitting `thread_id` AND lookup unavailable → fails explicitly asking for --thread.
      const olderPeerNoLookup: InboxGuideRouteFetch = async (path, init) => {
        if (path.includes("/thread?machines=1")) return new Response("{}", { status: 404 });
        return olderPeerFetch(path, init);
      };
      const olderPeerFail = await runGuideCli(
        ["share", "--inbox-message", r2OnB.message_id, "--machine", idB],
        {},
        root,
        { fetch: shareFetch, inboxFetch: olderPeerNoLookup },
      );
      expect(olderPeerFail.code).toBe(1);
      expect(olderPeerFail.stderr).toContain("--thread");

      // Missing earlier snapshot warns explicitly on stderr while still sharing round 2.
      const missingEarlierFetch: InboxGuideRouteFetch = async (path, init) => {
        if (path.endsWith(`/messages/${r1OnB.message_id}/guide`)) return new Response(JSON.stringify({ error: "gone" }), { status: 404 });
        return baseFetchA(path, init);
      };
      const withWarning = await runGuideCli(
        ["share", "--inbox-message", r2OnB.message_id, "--machine", idB],
        {},
        root,
        { fetch: shareFetch, inboxFetch: missingEarlierFetch },
      );
      expect(withWarning.code).toBe(0);
      expect(withWarning.stderr).toContain("Warning: could not read earlier review");
      expect(withWarning.stderr).toContain(r1OnB.message_id);

      // Contradictory --thread, wrong machine, missing guide, and tampered snapshot bytes all fail closed.
      const uploadsBeforeGuards = uploads.length;
      expect((await runGuideCli(["share", "--inbox-message", r2OnB.message_id, "--machine", idB, "--thread", r1OnA.thread_id], {}, root, { fetch: shareFetch, inboxFetch: baseFetchA })).code).toBe(1);
      expect((await runGuideCli(["share", "--inbox-message", "msg_does_not_exist", "--machine", idB], {}, root, { fetch: shareFetch, inboxFetch: baseFetchA })).code).toBe(1);
      expect((await runGuideCli(["share", "--inbox-message", r2OnB.message_id, "--machine", "ibx_01ZZZZZZZZZZZZZZZZZZZZZZZZ"], {}, root, { fetch: shareFetch, inboxFetch: baseFetchA })).code).toBe(1);

      const tamperedFetch: InboxGuideRouteFetch = async (path, init) => {
        const res = await baseFetchA(path, init);
        if (path.endsWith(`/messages/${r2OnB.message_id}/guide`) && res.status === 200) {
          const text = await res.text();
          return new Response(text.replace("Harden the refresh path.", "Tampered intent."), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return res;
      };
      const tampered = await runGuideCli(
        ["share", "--inbox-message", r2OnB.message_id, "--machine", idB],
        {},
        root,
        { fetch: shareFetch, inboxFetch: tamperedFetch },
      );
      expect(tampered.code).toBe(1);
      expect(tampered.stderr).toContain("SHA-256 mismatch");
      expect(uploads.length).toBe(uploadsBeforeGuards);

      // Offline peer fails cleanly with zero uploads.
      serverB.stop();
      const offline = await runGuideCli(
        ["share", "--inbox-message", r2OnB.message_id, "--machine", idB],
        {},
        root,
        { fetch: shareFetch, inboxFetch: baseFetchA },
      );
      expect(offline.code).toBe(1);
      expect(uploads.length).toBe(uploadsBeforeGuards);
    } finally {
      try { serverA.stop(); } catch {}
      try { serverB.stop(); } catch {}
    }
  });
});
