import { networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSwiftDropServer } from './signalingServer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env['PORT'] ?? 8787);
const host = process.env['HOST'] ?? '0.0.0.0';

let iceServers: RTCIceServer[] | undefined;
if (process.env['SWIFTDROP_ICE_SERVERS']) {
  try {
    iceServers = JSON.parse(process.env['SWIFTDROP_ICE_SERVERS']) as RTCIceServer[];
  } catch (err) {
    console.warn('Invalid SWIFTDROP_ICE_SERVERS JSON, falling back to default STUN:', err);
  }
}

const staticDir =
  process.env['NODE_ENV'] === 'production'
    ? resolve(__dirname, '../../web/dist')
    : undefined;

const server = createSwiftDropServer({
  port,
  host,
  staticDir,
  iceServers,
});

function getLanIpv4Addresses(): string[] {
  const nets = networkInterfaces();
  const ips: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

server
  .listen()
  .then(({ port: boundPort }) => {
    const lanIps = getLanIpv4Addresses();
    console.log('\n⚡ SwiftDrop Signaling & E2EE Relay Server started');
    console.log(`   Local WS:   ws://localhost:${boundPort}/ws`);
    console.log(`   Health:     http://localhost:${boundPort}/health`);
    if (lanIps.length > 0) {
      for (const ip of lanIps) {
        console.log(`   LAN WebUI:  http://${ip}:5173  (Dev) / http://${ip}:${boundPort} (Prod)`);
      }
    }
    console.log('');
  })
  .catch((err) => {
    console.error('Failed to start SwiftDrop server:', err);
    process.exit(1);
  });
