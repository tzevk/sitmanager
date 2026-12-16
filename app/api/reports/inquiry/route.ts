/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from 'next/server';
import { getPool } from '@/lib/db';
import { requirePermission } from '@/lib/api-auth';
import { cache, cacheTTL } from '@/lib/cache';
import { logReportCacheTiming } from '@/lib/report-timing';
import { ALLOWED_INQUIRY_STATUSES } from '@/lib/services/inquiry.service';

async function resolveInquiryTableName(pool: any): Promise<string> {
  const [rows] = await pool.query(
    `SELECT TABLE_NAME
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND LOWER(TABLE_NAME) = 'student_inquiry'
     ORDER BY CASE WHEN TABLE_NAME = 'Student_Inquiry' THEN 0 ELSE 1 END
     LIMIT 1`
  );
  return String((rows as any[])[0]?.TABLE_NAME || '').trim() || 'Student_Inquiry';
}

export async function GET(req: NextRequest) {
  try {
    const startedAt = Date.now();
    const auth = await requirePermission(req, 'inquiry.view');
    if (auth instanceof NextResponse) return auth;

    const pool = getPool();
  const inquiryTable = await resolveInquiryTableName(pool);
    const url = req.nextUrl;

    const dateFrom = url.searchParams.get('dateFrom') || '';
    const dateTo = url.searchParams.get('dateTo') || '';
    // 'inquiry' (default) filters by Inquiry_Dt — when the inquiry/lead
    // actually came in. 'software' filters by Date_Added — when it was
    // entered into the system, which can lag behind (or predate re-entry of)
    // the real inquiry date.
    const dateFieldParam = url.searchParams.get('dateField') || 'inquiry';
    const dateField: 'inquiry' | 'software' = dateFieldParam === 'software' ? 'software' : 'inquiry';
    const courseId = url.searchParams.get('courseId') || '';
    const batchType = url.searchParams.get('batchType') || '';
    const batchId = url.searchParams.get('batchId') || '';
    const inquiryType = url.searchParams.get('inquiryType') || '';
    const inquiryFrom = url.searchParams.get('inquiryFrom') || '';

    if (!dateFrom || !dateTo) {
      return NextResponse.json({ error: 'From Date and To Date are required' }, { status: 400 });
    }

    const cacheKey = `report:inquiry:data:v4:${dateFrom}:${dateTo}:${dateField}:${courseId}:${batchType}:${batchId}:${inquiryType}:${inquiryFrom}`;
    const cachedData = await cache.get<any>(cacheKey);
    if (cachedData) {
      logReportCacheTiming('inquiry.report', startedAt, 'HIT', { dateFrom, dateTo, dateField, courseId, batchType, batchId, inquiryType, inquiryFrom });
      return NextResponse.json(cachedData, {
        headers: { 'Cache-Control': 'private, max-age=30, stale-while-revalidate=60', 'X-Cache': 'HIT' },
      });
    }

    // Student_Inquiry.Inquiry_Dt is a VARCHAR stored in mixed formats — parse to DATE.
    const inquiryDtAsDate =
      `DATE(COALESCE(`
      + `STR_TO_DATE(SUBSTRING(si.Inquiry_Dt, 1, 19), '%Y-%m-%d %H:%i:%s'),`
      + `STR_TO_DATE(SUBSTRING(si.Inquiry_Dt, 1, 10), '%Y-%m-%d'),`
      + `STR_TO_DATE(SUBSTRING(si.Inquiry_Dt, 1, 10), '%d-%m-%Y'),`
      + `STR_TO_DATE(SUBSTRING(si.Inquiry_Dt, 1, 10), '%d/%m/%Y'),`
      + `STR_TO_DATE(SUBSTRING(si.Inquiry_Dt, 1, 10), '%d.%m.%Y'),`
      + `STR_TO_DATE(SUBSTRING(si.Inquiry_Dt, 1, 10), '%Y/%m/%d'),`
      + `DATE('1970-01-01')`
      + `))`;

    // Date_Added ("software date" — when the record was actually entered into
    // the system) is sparsely populated and has some corrupted/truncated
    // values (e.g. time-only fragments) — those simply fail every format
    // below and fall back to 1970-01-01, which naturally excludes them from
    // any real date-range filter rather than crashing the query.
    const dateAddedAsDate =
      `DATE(COALESCE(`
      + `STR_TO_DATE(SUBSTRING(si.Date_Added, 1, 19), '%Y-%m-%d %H:%i:%s'),`
      + `STR_TO_DATE(SUBSTRING(si.Date_Added, 1, 10), '%Y-%m-%d'),`
      + `STR_TO_DATE(SUBSTRING(si.Date_Added, 1, 10), '%d-%m-%Y'),`
      + `STR_TO_DATE(SUBSTRING(si.Date_Added, 1, 10), '%d/%m/%Y'),`
      + `STR_TO_DATE(SUBSTRING(si.Date_Added, 1, 10), '%d.%m.%Y'),`
      + `STR_TO_DATE(SUBSTRING(si.Date_Added, 1, 10), '%Y/%m/%d'),`
      + `DATE('1970-01-01')`
      + `))`;

    const filterDateAsDate = dateField === 'software' ? dateAddedAsDate : inquiryDtAsDate;

    const conditions: string[] = [
      '(si.IsDelete = 0 OR si.IsDelete IS NULL)',
      `${filterDateAsDate} >= ?`,
      `${filterDateAsDate} <= ?`,
    ];
    const params: any[] = [dateFrom, dateTo];

    if (courseId) {
      conditions.push('si.Course_Id = ?');
      params.push(parseInt(courseId));
    }

    if (batchType) {
      // batchType is a mst_batchcategory name (e.g. "Online"). The mode the student
      // asked for lives on the inquiry itself (Batch_Category_id) — stored either as
      // the category name ("Online", "Weekend Batches") or as its numeric id ("6").
      // The linked batch's category is only a
      // fallback for inquiries with no category of their own.
      const [catRows] = await pool.query(
        'SELECT id FROM mst_batchcategory WHERE LOWER(TRIM(BatchCategory)) = LOWER(TRIM(?)) LIMIT 1',
        [batchType]
      ) as any;
      const catId = (catRows as any[])[0]?.id != null ? String((catRows as any[])[0].id) : '__none__';
      conditions.push(
        `(LOWER(TRIM(si.Batch_Category_id)) LIKE CONCAT(LOWER(TRIM(?)), '%')
          OR TRIM(si.Batch_Category_id) = ?
          OR ((si.Batch_Category_id IS NULL OR TRIM(si.Batch_Category_id) = '')
              AND LOWER(TRIM(COALESCE(bc.Category, bi.Category))) LIKE CONCAT(LOWER(TRIM(?)), '%')))`
      );
      params.push(batchType, catId, batchType);
    }

    if (batchId) {
      conditions.push('COALESCE(bc.Batch_Id, bi.Batch_Id) = ?');
      params.push(parseInt(batchId));
    }

    if (inquiryType) {
      conditions.push('si.Inquiry_Type = ?');
      params.push(inquiryType);
    }

    if (inquiryFrom) {
      conditions.push('si.Inquiry_From = ?');
      params.push(inquiryFrom);
    }

    const whereClause = `WHERE (${conditions.join(') AND (')})`;

    const baseSql = `
      FROM ${inquiryTable} si
      LEFT JOIN course_mst c ON si.Course_Id = c.Course_Id
      -- Student_Inquiry.Batch_Code mostly holds the batch CODE (e.g. "01169"); a few
      -- older rows hold the Batch_Id. Match by code first, then fall back to id.
      -- Deleted batches can share a code with a live one, so match live batches only
      -- (otherwise rows are duplicated).
      LEFT JOIN batch_mst bc ON bc.Batch_code_Norm = si.Batch_Code_Norm AND (bc.IsDelete = 0 OR bc.IsDelete IS NULL)
      LEFT JOIN batch_mst bi ON bc.Batch_Id IS NULL AND bi.Batch_Id = si.Batch_Code
      -- The enquiry's own chosen category (stored as an id like "6" or a name like
      -- "Online"); shown in preference to the linked batch's category (ticket 105).
      LEFT JOIN mst_batchcategory mbc
        ON mbc.id = CASE WHEN TRIM(si.Batch_Category_id) REGEXP '^[0-9]+$' THEN TRIM(si.Batch_Category_id) END
      ${whereClause}
    `;

    // Step 1: Count
    const [[{ total: totalCount }]] = await pool.query(
      `SELECT COUNT(*) as total ${baseSql}`,
      params
    ) as any;

    if (totalCount === 0) {
      const responseData = {
        rows: [], total: 0, statusSummary: {},
        filters: { dateFrom, dateTo, dateField, courseId, batchType, batchId, inquiryType, inquiryFrom },
      };
      await cache.set(cacheKey, responseData, cacheTTL.short);
      logReportCacheTiming('inquiry.report', startedAt, 'MISS', { dateFrom, dateTo, courseId, batchType, batchId, inquiryType, inquiryFrom, total: 0 });
      return NextResponse.json(responseData, {
        headers: { 'Cache-Control': 'private, max-age=30, stale-while-revalidate=60', 'X-Cache': 'MISS' },
      });
    }

    // Step 2: Main data
    const [mainRows] = await pool.query(
      `SELECT
         si.Inquiry_Id   AS Student_Id,
         si.Student_Name,
         si.Sex,
         si.Present_Mobile,
         si.Present_Mobile2,
         si.Email,
         si.Inquiry_Dt,
         si.Inquiry_Type,
         si.Inquiry_From,
         CAST(NULLIF(TRIM(si.OnlineState), '') AS UNSIGNED) AS Status_id,
         si.Qualification,
         si.Discipline,
         si.Percentage,
         si.Discussion,
         c.Course_Name,
         COALESCE(bc.Batch_code, bi.Batch_code) AS Batch_code,
         COALESCE(
           NULLIF(TRIM(mbc.BatchCategory), ''),
           CASE WHEN TRIM(si.Batch_Category_id) REGEXP '^[0-9]+$' THEN NULL ELSE NULLIF(TRIM(si.Batch_Category_id), '') END,
           bc.Category, bi.Category
         ) AS Batch_Category
       ${baseSql}
       ORDER BY ${filterDateAsDate} DESC, si.Inquiry_Id DESC
       LIMIT 5000`,
      params
    ) as any;

    const dataRows = mainRows as any[];

    // Step 3: All follow-ups per inquiry (chronological order)
    const inquiryIds = dataRows.map((r: any) => r.Student_Id);
    const followUpMap = new Map<number, { date: string; discussion: string }[]>();

    if (inquiryIds.length > 0) {
      const ph = inquiryIds.map(() => '?').join(',');
      const [discRows] = await pool.query(
        `SELECT Inquiry_id, date, discussion
         FROM awt_inquirydiscussion
         WHERE (deleted = 0 OR deleted IS NULL) AND Inquiry_id IN (${ph})
         ORDER BY id ASC`,
        inquiryIds
      ) as any;
      for (const d of discRows as any[]) {
        const id = Number(d.Inquiry_id);
        const entry = {
          date: d.date ? String(d.date).slice(0, 10) : '',
          discussion: String(d.discussion || '').trim(),
        };
        if (!followUpMap.has(id)) followUpMap.set(id, []);
        followUpMap.get(id)!.push(entry);
      }
    }

    // Step 4: Status labels — same precedence as the Inquiry list: the inquiry-specific
    // names in ALLOWED_INQUIRY_STATUSES override status_master's student-lifecycle names.
    const inquiryStatusOverrides: Record<number, string> = Object.fromEntries(
      ALLOWED_INQUIRY_STATUSES.map((s) => [s.id, s.label])
    );
    const fallbackStatusMap: Record<number, string> = {
      1: 'New', 2: 'Contacted', 3: 'Inquiry', 4: 'Follow Up',
      5: 'Interested', 6: 'Not Interested', 7: 'Admitted', 8: 'Closed',
      9: 'DNC', 10: 'Converted', 12: 'Pending', 15: 'Callback',
      16: 'Visited', 18: 'On Hold', 19: 'Lost', 24: 'Hot Lead',
      25: 'Warm Lead', 26: 'Cold Lead', 27: 'Enrolled', 29: 'Dropped',
      33: 'Archived',
    };
    let statusMap: Record<number, string> = { ...fallbackStatusMap };
    try {
      const [statusRows] = await pool.query(
        `SELECT Id AS id, Status AS label FROM status_master WHERE (IsDelete = 0 OR IsDelete IS NULL) ORDER BY Id`
      ) as any;
      const dbMap: Record<number, string> = {};
      for (const s of statusRows as any[]) {
        if (s.id != null && s.label) dbMap[Number(s.id)] = String(s.label).trim();
      }
      if (Object.keys(dbMap).length > 0) statusMap = { ...dbMap, ...inquiryStatusOverrides };
    } catch {
      statusMap = { ...fallbackStatusMap, ...inquiryStatusOverrides };
    }
    const statusLabel = (id: number | null) =>
      (id != null && statusMap[id]) || (id != null ? `Status ${id}` : 'Open');

    const enriched = dataRows.map((r: any, idx: number) => ({
      srNo: idx + 1,
      Student_Id: r.Student_Id,
      Student_Name: r.Student_Name || '',
      Sex: r.Sex || '',
      Present_Mobile: r.Present_Mobile || '',
      Present_Mobile2: r.Present_Mobile2 || '',
      Email: r.Email || '',
      Inquiry_Dt: r.Inquiry_Dt,
      Inquiry_Type: r.Inquiry_Type || '',
      Inquiry_From: r.Inquiry_From || '',
      Status: statusLabel(r.Status_id),
      Status_id: r.Status_id,
      Qualification: r.Qualification || '',
      Discipline: r.Discipline || '',
      Percentage: r.Percentage || '',
      Course_Name: r.Course_Name || '',
      Batch_code: r.Batch_code || '',
      Batch_Category: r.Batch_Category || '',
      followUps: followUpMap.get(r.Student_Id) || [],
    }));

    // Count over every matching inquiry, not just the first 5000 rows returned.
    const [statusCounts] = await pool.query(
      `SELECT CAST(NULLIF(TRIM(si.OnlineState), '') AS UNSIGNED) AS Status_id, COUNT(*) AS cnt
       ${baseSql}
       GROUP BY Status_id`,
      params
    ) as any;
    const statusSummary: Record<string, number> = {};
    for (const r of statusCounts as any[]) {
      const label = statusLabel(r.Status_id == null ? null : Number(r.Status_id));
      statusSummary[label] = (statusSummary[label] || 0) + Number(r.cnt);
    }

    const responseData = {
      rows: enriched,
      total: Number(totalCount),
      statusSummary,
      filters: { dateFrom, dateTo, dateField, courseId, batchType, batchId, inquiryType, inquiryFrom },
    };
    await cache.set(cacheKey, responseData, cacheTTL.short);
    logReportCacheTiming('inquiry.report', startedAt, 'MISS', { dateFrom, dateTo, courseId, batchType, batchId, inquiryType, inquiryFrom, total: Number(totalCount) });
    return NextResponse.json(responseData, {
      headers: { 'Cache-Control': 'private, max-age=30, stale-while-revalidate=60', 'X-Cache': 'MISS' },
    });
  } catch (error: any) {
    console.error('Inquiry report API error:', error);
    return NextResponse.json(
      { error: 'Failed to generate inquiry report', details: error.message },
      { status: 500 }
    );
  }
}
