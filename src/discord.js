// Minimal client for the Discord desktop app's local RPC socket.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };
const READY_TIMEOUT_MS = 3000;
const LINUX_SANDBOXES = ['app/com.discordapp.Discord', 'snap.discord']; // Flatpak and Snap.

function socketPaths() {
  let dirs = ['\\\\?\\pipe\\'];
  if (process.platform !== 'win32') {
    dirs = [...new Set([process.env.XDG_RUNTIME_DIR, os.tmpdir(), '/tmp'].filter(Boolean))];
    if (process.platform === 'linux') dirs.push(...LINUX_SANDBOXES.map((app) => path.join(dirs[0], app)));
  }
  return dirs.flatMap((dir) => Array.from({ length: 10 }, (_, i) => path.join(dir, `discord-ipc-${i}`)));
}

export class Discord {
  open = true;

  constructor(socket, clientId, onError) {
    this.socket = socket;
    this.clientId = clientId;
    this.onError = onError;
    this.buffer = Buffer.alloc(0);
    this.ready = new Promise((resolve, reject) => {
      this.markReady = resolve;
      this.fail = reject;
    });
    socket.on('connect', () => this.send(OP.HANDSHAKE, { v: 1, client_id: clientId }));
    socket.on('data', (data) => this.receive(data));
    socket.on('error', (error) => this.end(error));
    socket.on('close', () => this.end(new Error('Discord closed the connection')));
    socket.setTimeout(READY_TIMEOUT_MS, () => this.end(new Error('Discord did not answer')));
  }

  // Tries each socket in turn: some may be left over, or belong to an app that never replies.
  static async connect(clientId, onError) {
    let reason = new Error('Discord is not running');
    for (const file of socketPaths()) {
      const discord = new Discord(net.createConnection(file), clientId, onError);
      try {
        await discord.ready;
        return discord;
      } catch (error) {
        if (error.code !== 'ENOENT') reason = error;
        if (error.fromDiscord) break;
      }
    }
    throw reason;
  }

  setActivity(activity) {
    this.send(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity }, nonce: randomUUID() });
  }

  send(op, payload) {
    const body = Buffer.from(JSON.stringify(payload));
    const head = Buffer.alloc(8);
    head.writeInt32LE(op, 0);
    head.writeInt32LE(body.length, 4);
    this.socket.write(Buffer.concat([head, body]));
  }

  receive(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    while (this.buffer.length >= 8) {
      const op = this.buffer.readInt32LE(0);
      const end = 8 + this.buffer.readInt32LE(4);
      if (this.buffer.length < end) return;
      const payload = JSON.parse(this.buffer.toString('utf8', 8, end));
      this.buffer = this.buffer.subarray(end);

      if (op === OP.PING) this.send(OP.PONG, payload);
      else if (op === OP.CLOSE) {
        this.end(Object.assign(new Error(`Discord closed the connection: ${payload.message}`), { fromDiscord: true }));
      } else if (payload.evt === 'READY') {
        this.socket.setTimeout(0);
        this.markReady();
      } else if (payload.evt === 'ERROR') {
        this.onError(new Error(`Discord rejected the activity: ${payload.data?.message}`));
      }
    }
  }

  end(error) {
    this.open = false;
    this.error ??= error;
    this.fail(error);
    this.socket.destroy();
  }
}
