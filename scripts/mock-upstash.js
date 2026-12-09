// Development-only stand-in for Upstash's REST API, backed by in-memory Redis.
// Lets the station and the cloud dashboard share one database without internet or credentials:
//   UPSTASH_REDIS_REST_URL=http://127.0.0.1:8079  UPSTASH_REDIS_REST_TOKEN=dev-token
import { createServer } from 'node:http';
import { MemoryRedis } from '../cloud/memory-redis.js';

const port = Number(process.argv[2]) || 8079;
const token = process.env.MOCK_UPSTASH_TOKEN || 'dev-token';
const redis = new MemoryRedis();
const run = command => { try { return { result: redis.execute(command) }; } catch (error) { return { error: error.message }; } };

createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'Unauthorized' });
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { error: 'Invalid JSON' }); }
  if (req.url === '/pipeline' || req.url === '/multi-exec') return send(200, body.map(run));
  const result = run(body);
  send(result.error ? 400 : 200, result);
}).listen(port, '127.0.0.1', () => console.log(`Mock Upstash REST on http://127.0.0.1:${port} (token: ${token})`));
