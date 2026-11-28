import http from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { AccessTokenClaims, verifyAccessToken } from '../common/auth.middleware';
import { env } from '../config/env';

interface AuthedSocket extends Socket {
  auth?: AccessTokenClaims;
}

export interface SocketGatewayOptions {
  canSubscribeSos?: (auth: AccessTokenClaims, sosId: string) => Promise<boolean>;
}

class SocketGateway {
  private io: SocketIOServer | null = null;

  attach(httpServer: http.Server, options?: SocketGatewayOptions): SocketIOServer {
    if (this.io) return this.io;

    const configuredOrigins = (env.CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    this.io = new SocketIOServer(httpServer, {
      path: '/socket.io',
      cors: {
        origin(origin, cb) {
          if (
            !origin ||
            origin === env.FRONTEND_URL ||
            configuredOrigins.includes(origin) ||
            origin.startsWith('http://localhost') ||
            origin.startsWith('https://localhost') ||
            origin.startsWith('capacitor://')
          ) {
            cb(null, true);
            return;
          }
          cb(null, false);
        },
        credentials: true,
      },
    });

    this.io.use((socket: AuthedSocket, next) => {
      const token =
        (socket.handshake.auth?.token as string | undefined) ||
        socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');

      if (!token) {
        next(new Error('UNAUTHORIZED'));
        return;
      }
      try {
        socket.auth = verifyAccessToken(token);
        next();
      } catch {
        next(new Error('TOKEN_INVALID'));
      }
    });

    this.io.on('connection', (socket: AuthedSocket) => {
      const auth = socket.auth;
      if (!auth) {
        socket.disconnect();
        return;
      }

      socket.join(`user:${auth.sub}`);
      socket.join(`role:${auth.role}`);
      for (const gid of auth.garageBranchIds) {
        socket.join(`garage:${gid}`);
      }
      for (const sid of auth.showroomBranchIds) {
        socket.join(`showroom:${sid}`);
      }

      socket.on('sos:subscribe', async (sosId: string, ack?: (res: { ok: boolean }) => void) => {
        if (typeof sosId !== 'string' || sosId.length > 64) {
          ack?.({ ok: false });
          return;
        }
        if (options?.canSubscribeSos) {
          const allowed = await options.canSubscribeSos(auth, sosId).catch(() => false);
          if (!allowed) {
            ack?.({ ok: false });
            return;
          }
        }
        socket.join(`sos:${sosId}`);
        ack?.({ ok: true });
      });
    });

    return this.io;
  }

  emitToUser(userId: string, event: string, payload: unknown): void {
    this.io?.to(`user:${userId}`).emit(event, payload);
  }

  emitToRole(role: 'RIDER' | 'GARAGE' | 'MANAGER' | 'SUPERVISOR' | 'ADMIN', event: string, payload: unknown): void {
    this.io?.to(`role:${role}`).emit(event, payload);
  }

  emitToGarage(garageBranchId: string, event: string, payload: unknown): void {
    this.io?.to(`garage:${garageBranchId}`).emit(event, payload);
  }

  emitToShowroom(showroomBranchId: string, event: string, payload: unknown): void {
    this.io?.to(`showroom:${showroomBranchId}`).emit(event, payload);
  }

  emitToSosRoom(sosId: string, event: string, payload: unknown): void {
    this.io?.to(`sos:${sosId}`).emit(event, payload);
  }
}

export const socketGateway = new SocketGateway();
