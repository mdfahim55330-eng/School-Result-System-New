"use strict";

const db = require("../db");
const config = require("../config");
const cache = require("../cache");
const { httpError } = require("../utils");
const { calculateFinalGPA } = require("./grading");
const { getExamReport } = require("./reports");

// ---------------------------------------------------------------------------
// Public lookup (roll + class + exam + year [+ group])
// ---------------------------------------------------------------------------

/**
 * Returns:
 *   { kind: "found", student }
 *   { kind: "ambiguous" }   -> the same roll is saved twice (old data)
 *   { kind: "none" }
 * Only PUBLISHED results are ever visible here.
 */
async function lookupPublished({ roll, class_name, exam_name, exam_year }) {
    const rows = await db.all(
        `SELECT id, name, roll, registration, class_name, group_name, exam_name, exam_year,
                institute_name, eiin, status
         FROM students
         WHERE roll = ? AND class_name = ? AND exam_name = ? AND exam_year = ?
           AND status = 'published'
         ORDER BY id ASC`,
        [roll, class_name, exam_name, Number(exam_year)]
    );

    if (rows.length === 0) return { kind: "none" };
    // Old data may (rarely) hold the same roll twice: never guess which student it is.
    if (rows.length > 1) return { kind: "ambiguous" };
    return { kind: "found", student: rows[0] };
}

/** Full marksheet data for one student row (same JSON shape the pages already use). */
async function buildResultData(student) {
    const examRow = await db.one(`SELECT id FROM exams WHERE class_name = ? AND exam_name = ? AND exam_year = ? LIMIT 1`, [student.class_name, student.exam_name, Number(student.exam_year)]);
    const notHeldRows = examRow ? await db.all(`SELECT subject_id FROM exam_not_held_subjects WHERE exam_id = ?`, [examRow.id]) : [];
    const notHeldIds = new Set(notHeldRows.map((row) => Number(row.subject_id)));
    const subjects = await db.all(
        `SELECT results.id, subjects.id AS subject_id, results.marks, results.grade, results.grade_point,
                results.is_fourth_subject, subjects.subject_name, subjects.subject_code,
                subjects.full_marks, subjects.subject_type
         FROM subjects
         LEFT JOIN results ON results.subject_id = subjects.id AND results.student_id = ?
         WHERE subjects.class_name = ?
         ORDER BY subjects.id ASC`, [student.id, student.class_name]
    );
    let totalMarks = 0, totalFullMarks = 0;
    subjects.forEach((s) => { if (!notHeldIds.has(Number(s.subject_id)) && s.marks !== null && s.marks !== undefined) { totalMarks += Number(s.marks || 0); totalFullMarks += Number(s.full_marks || 0); } });
    const final = calculateFinalGPA(subjects.filter((s) => !notHeldIds.has(Number(s.subject_id)) && s.marks !== null && s.marks !== undefined));
    const displayedSubjects = subjects.map((s) => notHeldIds.has(Number(s.subject_id)) ? { ...s, marks: "N/A", grade: "N/A", grade_point: null } : s);

    // position inside the whole class (cached, so many people can search at once)
    const report = await cache.remember(
        `report:${student.class_name}|${student.exam_name}|${student.exam_year}`,
        () => getExamReport({
            class_name: student.class_name,
            exam_name: student.exam_name,
            exam_year: student.exam_year
        })
    );
    const me = report.students.find((s) => s.id === student.id);
    const position = me && me.position !== null ? me.position : "-";

    return {
        student: {
            id: student.id,
            name: student.name,
            roll: student.roll,
            registration: student.registration,
            class_name: student.class_name,
            group_name: student.group_name,
            exam_name: student.exam_name,
            exam_year: student.exam_year,
            institute_name: student.institute_name || config.school.name,
            eiin: student.eiin || config.school.eiin || null
        },
        school: config.school,
        subjects: displayedSubjects,
        summary: {
            total_marks: totalMarks,
            total_full_marks: totalFullMarks,
            gpa: final.gpa,
            grade: final.grade,
            result: final.status,
            position
        }
    };
}

// ---------------------------------------------------------------------------
// Writing (always inside a transaction: pass the `client` from db.tx)
// ---------------------------------------------------------------------------

function mapWriteError(error) {
    if (error && error.code === "23505") {
        return httpError(409, "A student with this roll already exists for this class, exam, year and group.");
    }
    return error;
}

async function insertStudentWithResults(client, { exam, student, processed, final, status }) {
    let studentId;
    try {
        const inserted = await client.query(
            `INSERT INTO students
                (name, roll, registration, class_name, group_name, guardian_phone, exam_name, exam_year,
                 final_gpa, final_grade, result_status, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING id`,
            [
                student.name,
                student.roll,
                student.registration || "",
                exam.class_name,
                student.group_name || "",
                student.guardian_phone,
                exam.exam_name,
                exam.exam_year,
                final.gpa,
                final.grade,
                final.status,
                status
            ]
        );
        studentId = inserted.rows[0].id;
    } catch (error) {
        throw mapWriteError(error);
    }
    await insertResultRows(client, studentId, processed);
    return studentId;
}

async function insertResultRows(client, studentId, processed) {
    for (const p of processed) {
        await client.query(
            `INSERT INTO results (student_id, subject_id, marks, grade, grade_point, is_fourth_subject)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [studentId, p.subject_id, p.marks, p.grade, p.grade_point, p.is_fourth_subject]
        );
    }
}

async function replaceResults(client, studentId, processed) {
    await client.query(`DELETE FROM results WHERE student_id = $1`, [studentId]);
    await insertResultRows(client, studentId, processed);
}

module.exports = {
    lookupPublished,
    buildResultData,
    insertStudentWithResults,
    insertResultRows,
    replaceResults,
    mapWriteError
};
