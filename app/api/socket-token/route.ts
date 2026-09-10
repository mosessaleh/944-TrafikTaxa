import { NextResponse } from 'next/server';
import { getUserFromCookie, signToken } from '@/lib/auth';

/**
 * GET /api/socket-token - Issue a short-lived socket token for the logged-in user.
 * Used by client pages to authenticate against the socket.io server.
 */
export async function GET() {
  try {
    const user = await getUserFromCookie();
    if (!user) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    if (user.type !== 'user') {
      return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: 403 });
    }

    const token = signToken(
      { id: user.id, type: 'user' },
      { expiresIn: '1h' }
    );

    return NextResponse.json({ ok: true, token });
  } catch (error) {
    console.error('[API] Error issuing socket token:', error);
    return NextResponse.json({ ok: false, error: 'Could not issue socket token' }, { status: 500 });
  }
}
