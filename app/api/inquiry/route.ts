import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/lib/api-auth';
import { logTableActivity } from '@/lib/activity-log';
import { cached, invalidateCache } from '@/lib/db';
import { logEndpointTiming } from '@/lib/perf-log';
import {
  createInquiry,
  getInquiryById,
  listInquiries,
  updateInquiry,
  updateInquiryStatus,
} from '@/lib/services/inquiry.service';
import { allocateNewInquiry, notifyManualAssignment } from '@/lib/services/lead-allocation.service';
import { setAssignedCounsellor } from '@/lib/services/admission-closure.service';
import { isDuplicateKeyError } from '@/lib/services/inquiry-dedupe.service';
import { canSeeAllTasks } from '@/lib/services/my-tasks.service';
import { getPool } from '@/lib/db';

/** Assigned_Counsellor_Id from the form: number → assign, '' / null → clear, absent → leave as is. */
function counsellorFromBody(body: Record<string, unknown>): number | null | undefined {
  if (!('Assigned_Counsellor_Id' in body)) return undefined;
  const n = Number(body.Assigned_Counsellor_Id);
  return Number.isFinite(n) && n > 0 ? n : null;
}

type CounsellorSession = { userId: number; role: number; firstName?: string | null; lastName?: string | null };

/**
 * A lead that already has an Assigned Counsellor is locked to them: only that
 * counsellor or the sales manager / Super Admin (canSeeAllTasks) may change it.
 * Other counsellors' saves go through, but the owner is left as is (ticket 109 —
 * counsellors were re-pointing each other's leads to themselves from this form).
 * Returns true when a requested owner change was refused.
 */
async function applyCounsellor(inquiryId: number, body: Record<string, unknown>, session: CounsellorSession): Promise<boolean> {
  const by = session.userId;
  const counsellor = counsellorFromBody(body);
  if (counsellor === undefined) return false;
  const [cur] = await getPool().query('SELECT Assigned_User_Id FROM inquiry_assignments WHERE Inquiry_Id = ? LIMIT 1', [inquiryId]);
  const owner = (cur as { Assigned_User_Id: number }[])[0]?.Assigned_User_Id;
  if (owner != null && Number(owner) !== counsellor && Number(owner) !== by && !(await canSeeAllTasks(session))) {
    return true;
  }
  const changed = await setAssignedCounsellor(inquiryId, counsellor, by);
  if (changed && counsellor) await notifyManualAssignment([inquiryId], counsellor);
  if (changed) invalidateCache('dashboard-admission-closure');
  return false;
}

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  let perfStatus: 'ok' | 'error' = 'ok';
  let perfCode = 200;
  try {
    const auth = await requirePermission(req, 'inquiry.create');
    if (auth instanceof NextResponse) {
      perfCode = auth.status;
      return auth;
    }

    const body = await req.json();

    const out: { reEnquiryOf?: number } = {};
    const insertId = await createInquiry(body, auth.session.userId, out);
    if (out.reEnquiryOf) {
      // Same person, same programme: the existing lead was updated, nothing new created.
      invalidateCache('api:inquiry');
      return NextResponse.json({ success: true, Student_Id: insertId, reEnquiry: true });
    }

    await logTableActivity(req, {
      tableName: 'Student_Inquiry',
      action: 'CREATE',
      recordId: insertId,
      details: { studentName: body.Student_Name?.trim() ?? null, courseId: body.Course_Id ?? null },
    });

    // A counsellor picked on the form wins; auto-allocation then leaves the lead alone.
    await applyCounsellor(insertId, body, auth.session);
    await allocateNewInquiry(insertId, auth.session.userId);
    invalidateCache('api:inquiry');

    return NextResponse.json({ success: true, Student_Id: insertId });
  } catch (error: unknown) {
    perfStatus = 'error';
    const message = error instanceof Error ? error.message : 'Unknown error';
    const status = (error as { status?: number }).status ?? 500;
    perfCode = status;
    if (status === 400) return NextResponse.json({ error: message }, { status: 400 });
    console.error('Create inquiry error:', error);
    return NextResponse.json({ error: 'Failed to create inquiry', details: message }, { status: 500 });
  } finally {
    logEndpointTiming({
      endpoint: '/api/inquiry',
      method: 'POST',
      durationMs: Date.now() - startedAt,
      status: perfStatus,
      code: perfCode,
    });
  }
}

export async function GET(req: NextRequest) {
  const startedAt = Date.now();
  let perfStatus: 'ok' | 'error' = 'ok';
  let perfCode = 200;
  try {
    const auth = await requirePermission(req, 'inquiry.view');
    if (auth instanceof NextResponse) {
      perfCode = auth.status;
      return auth;
    }

    const url = req.nextUrl;
    const singleId = url.searchParams.get('id');

    if (singleId) {
      const id = parseInt(singleId);
      const row = await cached(`api:inquiry:single:${id}`, 20_000, () => getInquiryById(id));
      if (!row) {
        perfCode = 404;
        return NextResponse.json({ error: 'Inquiry not found' }, { status: 404 });
      }
      return NextResponse.json({ inquiry: row });
    }

    const queryKey = url.searchParams.toString();
    const result = await cached(`api:inquiry:list:${queryKey}`, 20_000, async () => listInquiries({
      page: Math.max(1, parseInt(url.searchParams.get('page') || '1')),
      limit: Math.min(100, Math.max(10, parseInt(url.searchParams.get('limit') || '25'))),
      pinnedInquiryId: Math.max(0, parseInt(url.searchParams.get('pinnedInquiryId') || '0')),
      search: url.searchParams.get('search')?.trim() || '',
      discipline: url.searchParams.get('discipline') || '',
      inquiryType: url.searchParams.get('inquiryType') || '',
      leadTag: url.searchParams.get('leadTag')?.trim() || '',
      leadTemperature: url.searchParams.get('leadTemperature') || '',
      location: (url.searchParams.get('location') || '').trim(),
      training: url.searchParams.get('training') || '',
      batchCategory: url.searchParams.get('batchCategory') || '',
      statusId: url.searchParams.get('status') || '',
      duplicatesOnly: url.searchParams.get('duplicatesOnly') === '1',
      dateFrom: url.searchParams.get('dateFrom') || '',
      dateTo: url.searchParams.get('dateTo') || '',
      puneOnly: url.searchParams.get('puneOnly') === '1',
      followUpDue: url.searchParams.get('followUpDue') === '1',
    }));

    return NextResponse.json(result);
  } catch (error: unknown) {
    perfStatus = 'error';
    const message = error instanceof Error ? error.message : 'Unknown error';
    const status = (error as { status?: number }).status ?? 500;
    perfCode = status;
    if (status === 400) return NextResponse.json({ error: message }, { status: 400 });
    console.error('Inquiry GET error:', error);
    return NextResponse.json({ error: 'Failed to fetch inquiry data', details: message }, { status: 500 });
  } finally {
    logEndpointTiming({
      endpoint: '/api/inquiry',
      method: 'GET',
      durationMs: Date.now() - startedAt,
      status: perfStatus,
      code: perfCode,
      meta: { hasId: req.nextUrl.searchParams.has('id') },
    });
  }
}

// Lightweight status-only update, used by the discussion area's status dropdown
// (status sourced from status_master). Cheaper than the full PUT/updateInquiry.
export async function PATCH(req: NextRequest) {
  const startedAt = Date.now();
  let perfStatus: 'ok' | 'error' = 'ok';
  let perfCode = 200;
  try {
    const auth = await requirePermission(req, ['inquiry.update', 'inquiry.edit']);
    if (auth instanceof NextResponse) {
      perfCode = auth.status;
      return auth;
    }

    const body = await req.json().catch(() => ({}));
    const inquiryId = Number(body?.Student_Id ?? body?.inquiryId);
    const statusId = Number(body?.Status_id ?? body?.statusId);

    if (!Number.isInteger(inquiryId) || inquiryId <= 0) {
      perfCode = 400;
      return NextResponse.json({ error: 'Valid Student_Id is required' }, { status: 400 });
    }

    await updateInquiryStatus(inquiryId, statusId, auth.session.userId);

    await logTableActivity(req, {
      tableName: 'Student_Inquiry',
      action: 'UPDATE',
      recordId: inquiryId,
      details: { statusId },
    });

    invalidateCache('api:inquiry');

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    perfStatus = 'error';
    const message = error instanceof Error ? error.message : 'Unknown error';
    const status = (error as { status?: number }).status ?? 500;
    perfCode = status;
    if (status === 400) return NextResponse.json({ error: message }, { status: 400 });
    console.error('Update inquiry status error:', error);
    return NextResponse.json({ error: 'Failed to update status', details: message }, { status: 500 });
  } finally {
    logEndpointTiming({
      endpoint: '/api/inquiry',
      method: 'PATCH',
      durationMs: Date.now() - startedAt,
      status: perfStatus,
      code: perfCode,
    });
  }
}

export async function PUT(req: NextRequest) {
  const startedAt = Date.now();
  let perfStatus: 'ok' | 'error' = 'ok';
  let perfCode = 200;
  try {
    const auth = await requirePermission(req, ['inquiry.update', 'inquiry.edit']);
    if (auth instanceof NextResponse) {
      perfCode = auth.status;
      return auth;
    }

    const body = await req.json();
    const { Student_Id } = body;

    if (!Student_Id) {
      perfCode = 400;
      return NextResponse.json({ error: 'Student_Id is required' }, { status: 400 });
    }

    await updateInquiry(Number(Student_Id), body, auth.session.userId);
    const counsellorLocked = await applyCounsellor(Number(Student_Id), body, auth.session);

    await logTableActivity(req, {
      tableName: 'Student_Inquiry',
      action: 'UPDATE',
      recordId: Student_Id,
      details: { studentName: body.Student_Name?.trim() ?? null, statusId: body.Status_id ?? null },
    });

    invalidateCache('api:inquiry');

    return NextResponse.json({ success: true, counsellorLocked });
  } catch (error: unknown) {
    perfStatus = 'error';
    const message = error instanceof Error ? error.message : 'Unknown error';
    const status = (error as { status?: number }).status ?? 500;
    perfCode = status;
    if (status === 400) return NextResponse.json({ error: message }, { status: 400 });
    if (isDuplicateKeyError(error)) {
      perfCode = 409;
      return NextResponse.json({ error: 'This person already has a lead for this training programme. Open that lead instead.' }, { status: 409 });
    }
    console.error('Update inquiry error:', error);
    return NextResponse.json({ error: 'Failed to update inquiry', details: message }, { status: 500 });
  } finally {
    logEndpointTiming({
      endpoint: '/api/inquiry',
      method: 'PUT',
      durationMs: Date.now() - startedAt,
      status: perfStatus,
      code: perfCode,
    });
  }
}
