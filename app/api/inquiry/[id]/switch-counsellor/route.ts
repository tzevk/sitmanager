import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/lib/api-auth';
import { logTableActivity } from '@/lib/activity-log';
import { invalidateCache } from '@/lib/db';
import { switchCounsellor } from '@/lib/services/lead-allocation.service';

export const runtime = 'nodejs';

/** POST { toUserId, reason } — move a lead to another counsellor, with a reason. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await requirePermission(req, ['inquiry.update', 'inquiry.edit']);
    if (auth instanceof NextResponse) return auth;

    const { id } = await params;
    const inquiryId = Number(id);
    const body = await req.json().catch(() => ({}));
    const toUserId = Number(body?.toUserId);
    const reason = String(body?.reason ?? '').trim();

    if (!Number.isInteger(inquiryId) || inquiryId <= 0) {
      return NextResponse.json({ error: 'Invalid inquiry id' }, { status: 400 });
    }
    if (!Number.isInteger(toUserId) || toUserId <= 0) {
      return NextResponse.json({ error: 'Choose the counsellor to switch to' }, { status: 400 });
    }
    if (reason.length < 5) {
      return NextResponse.json({ error: 'Please give a reason for the switch' }, { status: 400 });
    }

    const result = await switchCounsellor(inquiryId, toUserId, reason.slice(0, 200), auth.session.userId);
    if (result.changed) {
      await logTableActivity(req, {
        tableName: 'Student_Inquiry',
        action: 'UPDATE',
        recordId: inquiryId,
        details: { switchCounsellor: { from: result.fromUserId, to: toUserId, reason } },
      });
      invalidateCache('api:inquiry');
      invalidateCache('dashboard-admission-closure');
    }
    return NextResponse.json({ success: true, changed: result.changed });
  } catch (error: unknown) {
    const status = (error as { status?: number }).status ?? 500;
    const message = error instanceof Error ? error.message : 'Unknown error';
    if (status !== 500) return NextResponse.json({ error: message }, { status });
    console.error('Switch counsellor error:', error);
    return NextResponse.json({ error: 'Could not switch counsellor' }, { status: 500 });
  }
}
