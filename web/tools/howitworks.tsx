import { Card } from "../ui.tsx";

export function HowItWorks({ devId }: { devId: string }) {
  const origin = location.origin;
  return (
    <div class="stack prose-sm">
      <Card>
        <h3>The Doroko bridge</h3>
        <p class="small">Every agent Doroko starts (chat, single runs, continuous development) gets a private link back to Doroko: a small HTTP API on the device's loopback, with a token that only works while that reply runs. A few lines naming what is available are added to the agent's instructions; the docs are small linked skills (<code>GET /skill</code> is the index, <code>GET /skill/ask</code> one topic with its enforced rules), and every API answer links its skill. Claude Code and opencode also get it as an MCP server named <code>doroko</code>, so the functions show up as native tools.</p>
        <dl class="kv">
          <dt>Ask</dt><dd>A question card with buttons in the conversation; the agent waits for your answer. Also under Notifications on the Chats page.</dd>
          <dt>Notify</dt><dd>Milestones and problems, in the conversation, Notifications on the Chats page and (if allowed) a browser notification.</dd>
          <dt>Progress</dt><dd>A live progress bar under the reply.</dd>
          <dt>Calendar</dt><dd>The agent plans its own follow-up (“check the deploy in 30 minutes”), or work for another agent on the same device.</dd>
          <dt>Tools</dt><dd>Your scripts and web requests, with secrets kept on the device.</dd>
          <dt>Skills</dt><dd>Your written instructions, read on demand.</dd>
        </dl>
        <p class="faint xs">The bridge listens on 127.0.0.1 only, refuses browsers, and each token dies with its reply. Questions are only offered in chat, where someone can answer.</p>
      </Card>
      <Card>
        <h3>Many tools, small context</h3>
        <p class="small">Agents see a tree, not a list, and open only what they need: the index names each capability with a count (“tools: 37 in 5 groups”), a capability's page lists its tools (or, past 15, its groups), and each group and each tool has its own page. Over MCP an agent gets just a few tools up front (ask, notify, schedule, context, your pinned tools), plus <code>doroko_guide</code> to read any page and <code>doroko_call</code> to run anything by address, such as <code>tools/deploy</code>.</p>
        <dl class="kv">
          <dt>Group</dt><dd>Where a tool or skill is listed (deploy, db, …). Default: general.</dd>
          <dt>Pinned</dt><dd>Offered directly to every agent. With 5 or fewer tools, all are.</dd>
        </dl>
      </Card>
      <Card>
        <h3>Add tools from scripts</h3>
        <p class="small">Tools and calendar tasks are ordinary Doroko API calls, so you can manage them with the same signed-in session the dashboard uses (cookie, <code>Origin</code> and <code>X-CSRF-Token</code> headers):</p>
        <pre class="codeblock">{`POST ${origin}/api/devices/${devId}/rpc
{"method": "tools.save", "params": {
  "kind": "script", "name": "run_tests", "description": "Run the test suite",
  "group": "ci", "pinned": true,
  "command": ["npm", "test", "--", "{{filter}}"],
  "params": [{"name": "filter", "type": "string", "description": "test name filter", "required": false}]
}}`}</pre>
        <p class="faint xs">Methods: tools.list, tools.save, tools.delete, tools.run, chat.answer. The calendar: <code>GET</code> and <code>POST /api/calendar</code>, <code>PATCH</code> and <code>DELETE /api/calendar/&lt;id&gt;</code>, <code>GET /api/queue</code>.</p>
      </Card>
    </div>
  );
}
