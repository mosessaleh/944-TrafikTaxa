// =============================================================================
// اختبارات وحدة lib/session-manager.ts — دورة الرموز (بمخزن وهمي ثابت)
// =============================================================================

let mockState;

jest.mock('@/lib/db', () => {
  const state = {
    sessions: [],
    blacklist: new Map(),
  };
  mockState = state;
  const prisma = {
    driverSession: {
      findMany: jest.fn(async ({ where }) =>
        state.sessions.filter(
          (s) =>
            (where.driverId === undefined || s.driverId === where.driverId) &&
            (where.isRevoked === undefined || s.isRevoked === where.isRevoked)
        )
      ),
      findUnique: jest.fn(async ({ where }) => {
        const found = state.sessions.find(
          (s) =>
            (where.jti !== undefined && s.jti === where.jti) ||
            (where.refreshToken !== undefined && s.refreshToken === where.refreshToken)
        );
        return found ? { ...found } : null;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        let count = 0;
        for (const s of state.sessions) {
          let match = true;
          if (where.id !== undefined && s.id !== where.id) match = false;
          if (where.isRevoked !== undefined && s.isRevoked !== where.isRevoked) match = false;
          if (where.refreshToken !== undefined && s.refreshToken !== where.refreshToken) match = false;
          if (where.expiresAt?.gt !== undefined && new Date(s.expiresAt) <= new Date(where.expiresAt.gt)) match = false;
          if (match) {
            Object.assign(s, data);
            count += 1;
          }
        }
        return { count };
      }),
      create: jest.fn(async ({ data }) => {
        const session = { id: state.sessions.length + 1, isRevoked: false, ...data };
        state.sessions.push(session);
        return session;
      }),
    },
    tokenBlacklist: {
      findUnique: jest.fn(async ({ where }) =>
        state.blacklist.has(where.jti) ? { jti: where.jti } : null
      ),
      upsert: jest.fn(async ({ where, create, update }) => {
        state.blacklist.set(where.jti, create || update);
        return create || update;
      }),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
  };
  return { prisma };
});

jest.mock('@/lib/email', () => ({ sendEmail: jest.fn() }));

const sessionManager = require('../../lib/session-manager');
const crypto = require('crypto');
const hashRefreshToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

function makeSession(driverId, jti, refreshToken, overrides = {}) {
  const expiresAt = new Date(Date.now() + 30 * 24 * 3600000);
  return {
    id: Math.floor(Math.random() * 1e6),
    driverId,
    jti,
    refreshToken,
    isRevoked: false,
    expiresAt,
    lastIpAddress: '1.2.3.4',
    lastUsedAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  mockState.sessions = [];
  mockState.blacklist.clear();
  jest.clearAllMocks();
});

describe('refreshAccessToken — التدوير', () => {
  test('تدوير ناجح: توكن جديد + إبطال jti القديم + تبديل هاش الـrefresh', async () => {
    mockState.sessions.push(makeSession(7, 'old-jti', hashRefreshToken('raw-refresh-1')));

    const result = await sessionManager.refreshAccessToken('raw-refresh-1', '5.6.7.8');
    expect(result).not.toBeNull();
    expect(result.driverId).toBe(7);
    expect(result.jti).not.toBe('old-jti');

    expect(mockState.blacklist.has('old-jti')).toBe(true);

    const reused = await sessionManager.refreshAccessToken('raw-refresh-1', '5.6.7.8');
    expect(reused).toBeNull();
  });

  test('جلسة ملغاة → null', async () => {
    mockState.sessions.push(makeSession(7, 'jti-x', hashRefreshToken('raw-x'), { isRevoked: true }));

    const result = await sessionManager.refreshAccessToken('raw-x', '1.1.1.1');
    expect(result).toBeNull();
  });

  test('جلسة منتهية → null', async () => {
    mockState.sessions.push(makeSession(7, 'jti-y', hashRefreshToken('raw-y'), { expiresAt: new Date(Date.now() - 1000) }));

    const result = await sessionManager.refreshAccessToken('raw-y', '1.1.1.1');
    expect(result).toBeNull();
  });

  test('تعارض متزامن (صفر صفوف محدثة) → null بلا كسر', async () => {
    mockState.sessions.push(makeSession(7, 'jti-z', hashRefreshToken('raw-z')));

    // محاكاة سباق: التحديث المشروط لا يلمس أي صف (توكن تغيّر بين القراءة والكتابة)
    const prismaUpdateMany = require('@/lib/db').prisma.driverSession.updateMany;
    prismaUpdateMany.mockResolvedValueOnce({ count: 0 });

    const result = await sessionManager.refreshAccessToken('raw-z', '1.1.1.1');
    expect(result).toBeNull();
  });
});

describe('createDriverSession — استبدال الجلسات', () => {
  test('revokeExisting: jti الجلسات المستبدلة يُدرج في القائمة السوداء', async () => {
    mockState.sessions.push(makeSession(9, 'jti-old-1', 'hash-1'));
    mockState.sessions.push(makeSession(9, 'jti-old-2', 'hash-2'));

    await sessionManager.createDriverSession(9, 'dev-1', 'Test', '1.1.1.1', 'ua', true);

    expect(mockState.blacklist.has('jti-old-1')).toBe(true);
    expect(mockState.blacklist.has('jti-old-2')).toBe(true);
    expect(mockState.sessions.filter((s) => s.isRevoked).length).toBe(2);
  });

  test('revokeExisting=false: الجلسات القائمة تبقى', async () => {
    mockState.sessions.push(makeSession(9, 'jti-keep', 'hash-keep'));

    await sessionManager.createDriverSession(9, 'dev-2', 'Test', '1.1.1.1', 'ua', false);

    expect(mockState.blacklist.has('jti-keep')).toBe(false);
    expect(mockState.sessions.filter((s) => !s.isRevoked).length).toBe(2);
  });
});
