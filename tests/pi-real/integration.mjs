// Run with a real local Neuralyzer service on 127.0.0.1:8787 and Pi 1.12.
// Requires the locally installed k4ush Claude fork and Claude CLI. No live provider is contacted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:http';
import { zstdDecompressSync } from 'node:zlib';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = resolve(root, 'tests/pi-real/fixture.ts');
const installedFork = resolve(homedir(), '.pi/agent/git/github.com/k4ush/pi-claude-code');
assert.equal(process.platform, 'darwin', 'Network isolation requires macOS sandbox-exec');
const health = await fetch('http://127.0.0.1:8787/health', { signal: AbortSignal.timeout(2000) });
assert.equal((await health.json()).ready, true, 'Start the local Neuralyzer service first');
const local = resolve(root, '.local'); mkdirSync(local, { recursive: true });
const dir = mkdtempSync(resolve(local, 'pi-real-'));
const fork = resolve(dir, 'adapter');
mkdirSync(fork);
cpSync(resolve(installedFork, 'src'), resolve(fork, 'src'), { recursive: true });
cpSync(resolve(installedFork, 'package.json'), resolve(fork, 'package.json'));
const streamPath = resolve(fork, 'src/stream.ts');
const stream = readFileSync(streamPath, 'utf8');
const seam = 'const response = await runClaudeRequest({\n        model: nativeModel(model.id),';
assert.equal(stream.split(seam).length, 2, 'Installed Claude fork no longer matches the loopback seam');
writeFileSync(streamPath, stream.replace(seam, 'const response = await runClaudeRequest({\n        upstreamUrl: process.env.NEURALYZER_TEST_UPSTREAM,\n        model: nativeModel(model.id),'));
const adapter = resolve(fork, 'src/index.ts');
const claudeCommand = resolve(dir, 'claude-wrapper');
writeFileSync(claudeCommand, '#!/bin/sh\nif [ "${1:-}" = auth ]; then printf \'%s\\n\' \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi\nexport ANTHROPIC_AUTH_TOKEN=synthetic-placeholder\nexec /opt/homebrew/bin/claude "$@"\n');
chmodSync(claudeCommand, 0o700);
const profile = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))';
const jwt = 'x.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic' } })).toString('base64url') + '.x';
const model = { codex: 'openai-codex/gpt-6.3-astra', anthropic: 'openrouter/anthropic/claude-sonnet-4.6', router: 'openrouter/openai/gpt-4o', claude: 'claude-code/default' };
const sse = events => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');

function response(provider, turn, alias) {
  const tool = turn === 1;
  const text = `Received ${alias}`;
  if (provider === 'router') {
    const delta = tool ? { tool_calls: [{ index: 0, id: 'call_1aB2cD3eF4gH5iJ6kL7mN8oP', type: 'function', function: { name: 'read', arguments: '{"path":"fixture.txt","offset":5,"limit":20}' } }] } : { content: text };
    return sse([{ id: 'synthetic', object: 'chat.completion.chunk', model: 'synthetic', choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] }]) + 'data: [DONE]\n\n';
  }
  if (provider === 'codex') {
    const item = tool ? { type: 'function_call', id: 'fc_' + 'ab'.repeat(25), call_id: 'call_' + 'ab'.repeat(16), name: 'read', arguments: '{"path":"fixture.txt","offset":5,"limit":20}', status: 'completed' } : { type: 'message', id: 'msg_synthetic', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    return sse([{ type: 'response.created', response: { id: 'resp_synthetic' } }, { type: 'response.output_item.added', output_index: 0, item }, { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: 'resp_synthetic', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }]);
  }
  const id = 'toolu_01mAvFdrdn44jWkEbNpB5VJ7';
  const events = [
    { type: 'message_start', message: { type: 'message', id: 'msg_synthetic', model: 'claude-opus-5-5', role: 'assistant', content: [], usage: { input_tokens: 10, output_tokens: 0 }, stop_reason: null, stop_sequence: null } },
    { type: 'content_block_start', index: 0, content_block: tool ? { type: 'tool_use', id, name: provider === 'claude' ? 'mcp__pi__read' : 'read', input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: '{"path":"fixture.txt","offset":5,"limit":20}' } : { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ];
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function run(provider, scenario = "normal") {
  const home = resolve(dir, `${provider}-${scenario}`); mkdirSync(home);
  const bodies = []; let alias;
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const packed = Buffer.concat(chunks);
    const raw = (req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(packed) : packed).toString();
    if (!raw) { res.writeHead(404).end(); return; }
    const body = JSON.parse(raw); bodies.push(body);
    const wire = JSON.stringify(body);
    alias ??= /Contact (\[[A-Z_]+_\d+\])/.exec(wire)?.[1];
    if (!alias) { res.writeHead(400).end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_synthetic' });
    res.end(response(provider, bodies.length, alias));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    writeFileSync(resolve(home, 'models.json'), JSON.stringify({ providers: { 'openai-codex': { baseUrl: base, apiKey: jwt }, openrouter: { baseUrl: base + '/v1', apiKey: 'synthetic' } } }));
    const shapes = resolve(home, 'shapes.jsonl');
    const marks = resolve(home, 'marks.jsonl');
    const args = ['-ne', '-nc', '-ns', '-np', '-nbt', '--no-mcp', '--no-session', '--mode', 'rpc', '--thinking', 'medium', '-e', fixture];
    if (provider === 'claude') args.push('-e', adapter);
    const system = scenario === 'oversized' ? 'X'.repeat(32001) : 'System instruction for a synthetic task.\n'.repeat(820) + 'System contact bob@example.com';
    assert.ok(system.length > 32000);
    args.push('-e', process.env.PI_REAL_EXTENSION || resolve(root, 'pi/neuralyzer.ts'), '--neuralyzer', '--model', model[provider], '--system-prompt', system);
    const env = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: home, PI_OFFLINE: '1', PI_REAL_SHAPES: shapes, PI_REAL_MARKS: marks, CLAUDE_CONFIG_DIR: resolve(home, 'claude'), PI_CLAUDE_CODE_COMMAND: claudeCommand, NEURALYZER_TEST_UPSTREAM: base };
    if (scenario === 'failure') env.PI_REAL_FAILURE = resolve(home, 'failure.log');
    const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, 'pi', ...args], { cwd: home, env });
    let buffer = '', settled = 0, stderr = '', events = [];
    child.stderr.on('data', chunk => stderr += chunk);
    child.stdout.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf('\n'); if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let event; try { event = JSON.parse(line); } catch { continue; }
        events.push(event);
        if (event.type === 'agent_settled') {
          settled++;
          if (scenario === 'normal' && settled === 1) child.stdin.write(JSON.stringify({ type: 'prompt', message: 'Followup contact carol@example.com' }) + '\n');
          else child.stdin.end();
        }
      }
    });
    child.stdin.write(JSON.stringify({ type: 'prompt', message: 'Contact alice@example.com' }) + '\n');
    const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
    const exit = await new Promise(done => child.on('close', done)); clearTimeout(timer);
    const errors = events.filter(e => e.type === 'message_end' && e.message?.errorMessage).map(e => e.message.errorMessage);
    const shape = readFileSync(shapes, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    console.log(JSON.stringify({ provider, scenario, exit, requests: bodies.length, attempts: shape.length, errors, stderrLength: stderr.length }));
    assert.equal(exit, 0, 'Pi exited unsuccessfully');
    if (scenario !== 'normal') {
      assert.ok(shape.length && errors.length, 'Expected a blocked Pi request');
      if (scenario === 'failure') assert.match(readFileSync(env.PI_REAL_FAILURE, 'utf8'), /503/);
      assert.equal(bodies.length, 0, 'Blocked request reached provider');
      return;
    }
    assert.equal(bodies.length, 3, 'Expected tool request, tool result, and followup');
    const nativeTools = provider === 'codex' ? bodies[0].input.find(item => item.type === 'additional_tools')?.tools : bodies[0].tools;
    assert.equal(nativeTools?.length, provider === 'claude' ? 13 : 12, 'Unexpected number of native tools');
    assert.match(JSON.stringify(bodies[1]), /(?:\\\"offset\\\":5|"offset":5)/, 'Tool offset not preserved');
    assert.match(JSON.stringify(bodies[1]), /(?:\\\"limit\\\":20|"limit":20)/, 'Tool limit not preserved');
    const recordedMarks = readFileSync(marks, 'utf8').trim().split('\n').map(JSON.parse).at(-1);
    assert.ok(recordedMarks.some(mark => /Contact \[[A-Z_]+_\d+\]/.test(mark.masked)), 'Missing masked initial prompt mark');
    assert.ok(recordedMarks.some(mark => /Followup contact \[[A-Z_]+_\d+\]/.test(mark.masked)), 'Missing masked followup prompt mark');
    for (const body of bodies) assert.doesNotMatch(JSON.stringify(body), /(?:alice|bob|carol|dana)@example\.com/, 'Synthetic private text reached provider');
    assert.match(JSON.stringify(bodies[1]), /Fixture owner \[[A-Z_]+_\d+\]/, 'Tool result was not scrubbed');
    assert.match(JSON.stringify(bodies[2]), /Followup contact \[[A-Z_]+_\d+\]/, 'Followup was not scrubbed');
    assert.ok(events.some(e => e.type === 'message_end' && JSON.stringify(e.message).includes('Received alice@example.com')), 'Assistant reply was not restored');
  } finally { server.closeAllConnections(); server.close(); }
}
for (const provider of ['codex', 'router', 'anthropic', 'claude']) {
  try { await run(provider); await run(provider, 'oversized'); await run(provider, 'failure'); }
  catch (error) { console.error(`${provider}: ${error.message}`); process.exitCode = 1; }
}
