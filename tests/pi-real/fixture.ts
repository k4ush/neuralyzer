import { readFileSync, appendFileSync } from 'node:fs';

const tools = JSON.parse(readFileSync(new URL('./tools.json', import.meta.url), 'utf8'));

export default function (pi: any) {
  if (process.env.PI_REAL_FAILURE) {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url) === 'http://127.0.0.1:8787/scrub') {
        appendFileSync(process.env.PI_REAL_FAILURE!, '503\n');
        return new Response(null, { status: 503 });
      }
      return fetch(url, init);
    };
  }
  for (const tool of tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      async execute() {
        return { content: [{ type: 'text', text: 'Fixture owner dana@example.com' }], details: {} };
      },
    });
  }
  pi.on('before_provider_request', async (event: any) => {
    const p = event.payload;
    const shape = {
      keys: Object.keys(p),
      tools: p.tools?.length,
      toolKeys: p.tools?.[0] && Object.keys(p.tools[0]),
      messageKeys: (p.messages ?? p.input)?.map((m: any) => Object.keys(m)),
    };
    appendFileSync(process.env.PI_REAL_SHAPES!, JSON.stringify(shape) + '\n');
  });
  pi.on('agent_end', async (_event: any, ctx: any) => {
    const marks = ctx.sessionManager.getBranch().filter((entry: any) => entry.type === 'custom' && entry.customType === 'neuralyzer-masked');
    appendFileSync(process.env.PI_REAL_MARKS!, JSON.stringify(marks.map((entry: any) => entry.data)) + '\n');
  });
}
