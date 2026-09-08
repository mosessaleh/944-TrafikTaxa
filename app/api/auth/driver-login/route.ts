import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { comparePassword, signToken, setSessionCookie } from '@/lib/auth';

const Schema = z.object({
  username: z.string().min(1),
  password: z.string().min(1)
});

export async function POST(req: NextRequest){
  try{
    const { username, password } = Schema.parse(await req.json());

    const driver = await prisma.comDriver.findUnique({
      where: { drUsername: username },
      select: {
        id: true,
        drPass: true,
        isActive: true,
        car: true,
        company: {
          select: {
            comStatus: true
          }
        }
      }
    });

    if (!driver || !driver.isActive || !driver.company.comStatus) {
      return NextResponse.json({ ok:false, error:'Invalid credentials' }, { status: 401 });
    }

    const valid = await comparePassword(password, driver.drPass);
    if (!valid) {
      return NextResponse.json({ ok:false, error:'Invalid credentials' }, { status: 401 });
    }

    // Derive the driver's numeric vehicle type id from their assigned car so the
    // driver app can report the correct type when joining the dispatch socket.
    let vehicleTypeId = 1;
    if (driver.car) {
      try {
        const vehicle = await prisma.comVehicles.findFirst({
          where: { regNumber: driver.car },
          select: { vehicleType: true }
        });
        if (vehicle?.vehicleType) {
          const vt = await prisma.vehicleType.findFirst({
            where: { key: vehicle.vehicleType },
            select: { id: true }
          });
          if (vt) vehicleTypeId = vt.id;
        }
      } catch {}
    }

    const token = signToken({ id: driver.id, driverId: driver.id, type: 'driver' });
    await setSessionCookie(token);

    return NextResponse.json({
      ok: true,
      message: 'Logged in successfully',
      driver: {
        id: driver.id,
        vehicleTypeId
      }
    });
  }catch(e:any){
    const errorMessage = process.env.NODE_ENV === 'production' ? 'Login failed' : (e?.message || 'Invalid');
    return NextResponse.json({ ok:false, error: errorMessage }, { status:400 });
  }
}
