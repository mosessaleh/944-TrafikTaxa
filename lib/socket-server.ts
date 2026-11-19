import { Server } from 'socket.io';

// يُخزَّن على globalThis حتى تشارك مسارات API المجمعة (webpack bundles)
// نفس نسخة الخادم مع عملية server.js — خلاف ذلك يعيد getSocketServer()
// قيمة null داخل مسارات API رغم تشغيل الخادم.
const g = globalThis as any;
const GLOBAL_KEY = '__944trafik_socket_io__';

export const setSocketServer = (socketServer: Server) => {
  g[GLOBAL_KEY] = socketServer;
};

export const getSocketServer = (): Server | null => {
  return g[GLOBAL_KEY] || null;
};