/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Pool } from 'mysql2/promise';

let nsdcColumnsReady = false;

export const NSDC_SOCIAL_CATEGORIES = ['General', 'OBC', 'SC', 'ST', 'EWS', 'Other'] as const;

/**
 * Ensure student_master.Aadhar_Number / Social_Category exist — standard NSDC
 * candidate-upload columns that had no home in the existing schema. Added lazily
 * (same convention as ensureAlumniColumn) rather than via a standalone migration.
 */
export async function ensureNsdcColumns(pool: Pool): Promise<void> {
  if (nsdcColumnsReady) return;

  const [existingCols] = await pool.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'student_master'
       AND COLUMN_NAME IN ('Aadhar_Number', 'Social_Category', 'Father_Name', 'Mother_Name')`
  ) as [any[], any];

  const present = new Set((existingCols as any[]).map((c) => c.COLUMN_NAME));

  if (!present.has('Aadhar_Number')) {
    await pool.query(`ALTER TABLE student_master ADD COLUMN \`Aadhar_Number\` VARCHAR(20) NULL`);
  }
  if (!present.has('Social_Category')) {
    await pool.query(`ALTER TABLE student_master ADD COLUMN \`Social_Category\` VARCHAR(20) NULL`);
  }

  if (!present.has('Father_Name')) {
    await pool.query(`ALTER TABLE student_master ADD COLUMN \`Father_Name\` VARCHAR(150) NULL`);
  }
  if (!present.has('Mother_Name')) {
    await pool.query(`ALTER TABLE student_master ADD COLUMN \`Mother_Name\` VARCHAR(150) NULL`);
  }

  nsdcColumnsReady = true;
}

const clean = (v: unknown) => {
  const s = String(v ?? '').trim();
  return s && s !== '0' && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined' ? s : '';
};
const join = (parts: unknown[], sep = ', ') => parts.map(clean).filter(Boolean).join(sep);

/**
 * student_master.Occupation holds free text from several forms over the years
 * ("Employee", "students", "self_employee", "Select", the string "NULL"...).
 * Legacy rows also hold bare codes 1/2/3 whose meaning is not recorded anywhere
 * (they never have a company/designation) — left blank rather than guessed.
 */
function normaliseEmployment(v: unknown): string {
  const s = clean(v);
  const k = s.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!k || k === 'select') return '';
  // Bare legacy codes 1/2/3 have no recorded meaning — leave blank rather than
  // print a code that reads like an error in the export.
  if (/^\d+$/.test(k)) return '';
  if (k.startsWith('self')) return 'Self-Employed';
  if (k.startsWith('student')) return 'Student';
  if (k.startsWith('unemploy')) return 'Unemployed';
  if (k === 'fresher') return 'Fresher';
  if (k.startsWith('employ') || k === 'experienced' || k === 'working') return 'Employed';
  return s;
}

export interface NsdcExtras {
  fatherName: string;
  motherName: string;
  aadhar: string;
  education: string;
  employmentStatus: string;
  employmentDetails: string;
}

/**
 * Education and employment details for the NSDC candidate export, plus
 * fallbacks for Father/Mother/Aadhar. The online admission form (online_admission_payload)
 * holds the fullest record; the student record and student_master_work_exp fill gaps.
 * `students` rows need Student_Id, Qualification, Discipline, Percentage, Occupation,
 * Company, Designation.
 */
export async function loadNsdcExtras(pool: Pool, students: any[]): Promise<Map<number, NsdcExtras>> {
  const ids = students.map((s) => Number(s.Student_Id)).filter((n) => n > 0);
  const out = new Map<number, NsdcExtras>();
  if (!ids.length) return out;

  const payloads = new Map<number, any>();
  try {
    // The online form row is keyed by Inquiry_Id (its own Student_Id is almost
    // never set), so reach it through the student's enquiry.
    const [rows] = await pool.query(
      `SELECT si.Student_Id AS __sid, p.*
       FROM student_inquiry si
       JOIN online_admission_payload p ON p.Inquiry_Id = si.Inquiry_Id
       WHERE si.Student_Id IN (?)
       UNION ALL
       SELECT p.Student_Id AS __sid, p.* FROM online_admission_payload p WHERE p.Student_Id IN (?)
       ORDER BY Updated_At ASC`, [ids.map(String), ids]
    ) as [any[], any];
    for (const r of rows) payloads.set(Number(r.__sid), r); // newest wins
  } catch { /* table absent in some environments */ }

  const work = new Map<number, any[]>();
  try {
    const [rows] = await pool.query(
      `SELECT Student_Id, Company, Designation, Duration, Exp_Year, Exp_Month, Status
       FROM student_master_work_exp
       WHERE Student_Id IN (?) AND (IsDelete = 0 OR IsDelete IS NULL)
       ORDER BY Exp_Id`, [ids]
    ) as [any[], any];
    for (const r of rows) {
      const k = Number(r.Student_Id);
      if (!work.has(k)) work.set(k, []);
      work.get(k)!.push(r);
    }
  } catch { /* ignore */ }

  const level = (name: string, deg: unknown, spec: unknown, inst: unknown, year: unknown, pct: unknown) => {
    const d = join([deg, spec], ' ');
    const rest = join([inst, clean(year) && `${clean(year)}`, clean(pct) && `${clean(pct)}%`]);
    return d || rest ? `${name}: ${join([d, rest], ' — ')}` : '';
  };

  for (const s of students) {
    const id = Number(s.Student_Id);
    const p = payloads.get(id) ?? {};
    const education = join([
      level('SSC', '', p.SSC_Board, p.SSC_School_Name, p.SSC_Year_Passing, p.SSC_Percentage),
      level('HSC', '', p.HSC_Stream, p.HSC_College_Name, p.HSC_Year_Passing, p.HSC_Percentage),
      level('ITI', p.ITI_Trade_Name, '', p.ITI_Institute_Name, p.ITI_Year_Passing, p.ITI_Percentage),
      level('Diploma', p.Diploma_Degree, p.Diploma_Specialization, p.Diploma_Institute, p.Diploma_Year_Passing, p.Diploma_Percentage),
      level('Graduation', p.Grad_Degree, p.Grad_Specialization, p.Grad_University, p.Grad_Year_Passing, p.Grad_Percentage),
      level('PG', p.PG_Degree, p.PG_Specialization, p.PG_University, p.PG_Year_Passing, p.PG_Percentage),
    ], '; ') || join([
      join([s.Qualification, /^\d+$/.test(clean(s.Discipline)) ? '' : s.Discipline], ' '),
      clean(s.Percentage) && `${clean(s.Percentage)}%`,
    ], ' — ');

    const w = work.get(id) ?? [];
    const employmentStatus = normaliseEmployment(p.Occupational_Status) || normaliseEmployment(s.Occupation) || (w.length ? 'Employed' : '');
    const exp = clean(p.Total_Experience) || join([clean(p.Working_From_Years) && `${clean(p.Working_From_Years)} yr`, clean(p.Working_From_Months) && `${clean(p.Working_From_Months)} mo`], ' ');
    const employmentDetails = join([
      p.Job_Organisation, p.Job_Designation, exp && `Experience: ${exp}`, p.Job_Description, p.Self_Employment_Details,
    ], '; ') || join([s.Company, s.Designation], '; ') || w.map((x) => join([
      x.Company, x.Designation, x.Duration || join([clean(x.Exp_Year) && `${clean(x.Exp_Year)} yr`, clean(x.Exp_Month) && `${clean(x.Exp_Month)} mo`], ' '),
    ], ', ')).join(' | ');

    out.set(id, {
      fatherName: clean(s.Father_Name) || clean(p.Father_Name),
      motherName: clean(s.Mother_Name) || clean(p.Mother_Name),
      aadhar: clean(s.Aadhar_Number) || clean(p.Aadhar_Number),
      education,
      employmentStatus,
      employmentDetails,
    });
  }
  return out;
}
