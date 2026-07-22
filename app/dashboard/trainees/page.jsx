'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '@/components/auth-provider';
import { databases, DB_ID, COLLECTIONS } from '@/lib/appwrite';
import {
    collectionAppearsNonEmpty,
    fetchAllDocuments,
    fetchCollectionOrEmpty,
} from '@/lib/fetch-all-documents';
import { TraineeStatus, TRAINEE_STATUS_HINT, normalizeConsentGivenForAppwrite } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Plus, RefreshCcw, Upload } from 'lucide-react';
import Link from 'next/link';
import { TraineeDialog } from '@/components/trainee-dialog';
import { TraineeTable } from '@/components/trainee-table';
import { toast } from '@/hooks/use-toast';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { COURSE_MODULE_LABELS } from '@/lib/course-module-labels';
import { getCourseFilterSelectOptions, getCourseKeyFromProgram, getTraineeCourseLabel, traineeMatchesCourseFilter, } from '@/lib/renewable-energy-courses';
import { assertValidTraineeLevel, enrichTraineeWithLevel, getTraineeLevelFilterSelectOptions, getTraineeLevelFromDoc, getTraineeLevelLabel, traineeMatchesLevelFilter, } from '@/lib/trainee-levels';
import { buildTrainerNameById, getTrainerIdFromProgram, resolveTrainerDisplayName, } from '@/lib/program-trainer';
import { assertValidPhone, isCompletePhone, phonesAreEquivalent } from '@/lib/phone';
import {
    buildEnrollmentsByTrainee,
    buildTraineeAfterCourseRemoval,
    getEnrollmentProgramId,
    getEnrollmentTraineeId,
    getProgramIdsFromTrainee,
    getTraineeLevelForProgram,
    getTraineeStatusForProgram,
    getLinkedProgramIdsForTrainee,
    mergeTraineeWithEnrollment,
    pickNextProgramIdAfterRemoval,
    pickPrimaryProgramId,
    resolveEnrollmentRemovalProgramId,
    resolveTraineeDialogProgramId,
    traineeHasMultipleCourses,
} from '@/lib/trainee-enrollment';
import {
    deleteEnrollmentForTraineeProgram,
    deleteEnrollmentsForTrainee,
    findEnrollmentRow,
    traineeAlreadyOnProgram,
    upsertTraineeEnrollment,
} from '@/lib/trainee-enrollment-sync';
function documentStableId(doc) {
    if (!doc)
        return '';
    return String(doc.$id ?? doc.documentId ?? doc.id ?? '').trim();
}
function getProgramLabel(value) {
    if (!value)
        return '';
    if (typeof value === 'string')
        return '';
    if (Array.isArray(value)) {
        const first = value[0];
        return getProgramLabel(first);
    }
    if (typeof value === 'object') {
        return value.title || value.name || value.program_name || '';
    }
    return '';
}
function sanitizeTraineePayload(data) {
    const cleaned = {};
    Object.entries(data).forEach(([key, value]) => {
        if (value === undefined || value === null)
            return;
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed === '')
                return;
            if (key === 'phone') {
                if (!isCompletePhone(trimmed))
                    return;
                cleaned[key] = assertValidPhone(trimmed, 'Phone');
                return;
            }
            if (key === 'next_of_kin_phone') {
                if (!isCompletePhone(trimmed))
                    return;
                cleaned[key] = assertValidPhone(trimmed, 'Next of kin phone');
                return;
            }
            if (key === 'gender') {
                const lower = trimmed.toLowerCase();
                if (lower === 'm' || lower === 'male') {
                    cleaned[key] = 'Male';
                    return;
                }
                if (lower === 'f' || lower === 'female') {
                    cleaned[key] = 'Female';
                    return;
                }
                throw new Error('Gender must be Male or Female.');
            }
            if (key === 'certification_status') {
                const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
                if (normalized === 'certified' || normalized === 'pending' || normalized === 'not_certified') {
                    cleaned[key] = normalized === 'not_certified' ? 'not-certified' : normalized;
                    return;
                }
                throw new Error('Certification status must be certified, pending, or not-certified.');
            }
            if (key === 'trainee_level') {
                const level = assertValidTraineeLevel(trimmed);
                cleaned[key] = level;
                return;
            }
            cleaned[key] = trimmed;
            return;
        }
        cleaned[key] = value;
    });
    if (typeof cleaned.consent_given === 'boolean' || typeof cleaned.consent_given === 'string') {
        cleaned.consent_given = normalizeConsentGivenForAppwrite(cleaned.consent_given);
    }
    if (!cleaned.certification_status) {
        cleaned.certification_status = 'pending';
    }
    return cleaned;
}
function buildTraineePayloadCandidates(payload, programId) {
    const base = { ...payload };
    // consent_date was removed from the schema — never send it.
    delete base.consent_date;
    delete base.consentDate;
    if (programId) {
        base.program_id = programId;
    }
    const levelKey = payload.trainee_level ? assertValidTraineeLevel(payload.trainee_level) : '';
    const withConsent = payload.consent_given != null && payload.consent_given !== ''
        ? {
        ...base,
            consent_given: normalizeConsentGivenForAppwrite(payload.consent_given),
        }
        : { ...base };
    delete withConsent.consent_date;
    delete withConsent.consentDate;
    const withoutConsent = { ...withConsent };
    delete withoutConsent.consent_given;
    const consentTrueFalse = withConsent.consent_given != null
        ? {
        ...withConsent,
            consent_given: withConsent.consent_given === 'yes' ? 'true' : 'false',
        }
        : null;
    const candidates = consentTrueFalse
        ? [withConsent, withoutConsent, consentTrueFalse]
        : [withConsent, withoutConsent];
    if (levelKey) {
        const withLevel = { ...withConsent, trainee_level: levelKey };
        const withCamelLevel = { ...withConsent, traineeLevel: levelKey };
        delete withCamelLevel.trainee_level;
        const withShortLevel = { ...withConsent, level: levelKey };
        delete withShortLevel.trainee_level;
        candidates.unshift(withShortLevel, withCamelLevel, withLevel);
    }
    else {
        const withoutLevel = { ...withConsent };
        delete withoutLevel.trainee_level;
        candidates.push(withoutLevel);
    }
    return candidates.map((c) => {
        const next = { ...c };
        delete next.consent_date;
        delete next.consentDate;
        return next;
    });
}
function isUnknownConsentDateAttributeError(message) {
    const msg = String(message || '');
    return /Unknown attribute:\s*["']consent_date["']/i.test(msg)
        || /Unknown attribute:\s*["']consentDate["']/i.test(msg);
}
async function updateTraineeProgramIdOnly(traineeId, programId) {
    const pid = String(programId || '').trim();
    if (!pid)
        throw new Error('Remaining course id is required.');
    const candidates = [
        { program_id: pid },
        { programId: pid },
    ];
    const attemptErrors = [];
    for (let i = 0; i < candidates.length; i++) {
        try {
            return await databases.updateDocument(DB_ID, COLLECTIONS.TRAINEES, traineeId, candidates[i]);
        }
        catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            attemptErrors.push(`Attempt ${i + 1}: ${msg}`);
        }
    }
    throw new Error(`Failed to update trainee course link. ${attemptErrors.join(' | ')}`);
}
function isUnknownTraineeLevelAttributeError(message) {
    const msg = String(message || '');
    return /Unknown attribute:\s*["'](trainee_level|traineeLevel|level)["']/i.test(msg);
}
function responseHasTraineeLevel(doc) {
    return Boolean(getTraineeLevelFromDoc(doc));
}
function throwTraineeLevelAttributeSetupError() {
    throw new Error('Participant level was not saved. In Appwrite → trainees collection → Attributes, add Enum `trainee_level` (or `level`) with values `beginner`, `technician`, and `trainer`, click Update, then save again.');
}
async function createTraineeWithFallback(payload, programId) {
    const levelKey = payload.trainee_level ? assertValidTraineeLevel(payload.trainee_level) : '';
    const candidates = buildTraineePayloadCandidates(payload, programId);
    const attemptErrors = [];
    let sawUnknownLevel = false;
    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        try {
            const doc = await databases.createDocument(DB_ID, COLLECTIONS.TRAINEES, 'unique()', {
                ...candidate,
                status: candidate.status || TraineeStatus.ENROLLED,
            });
            if (levelKey && !responseHasTraineeLevel(doc)) {
                throwTraineeLevelAttributeSetupError();
            }
            return doc;
        }
        catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (isUnknownTraineeLevelAttributeError(msg)) {
                sawUnknownLevel = true;
                attemptErrors.push(`Attempt ${i + 1}: ${msg}`);
                continue;
            }
            if (isUnknownConsentDateAttributeError(msg)) {
                // Attribute removed — retry next candidate (all candidates omit consent_date).
                attemptErrors.push(`Attempt ${i + 1}: ${msg}`);
                continue;
            }
            if (msg.includes('Participant level was not saved')) {
                throw error;
            }
            attemptErrors.push(`Attempt ${i + 1}: ${msg}`);
        }
    }
    if (levelKey && sawUnknownLevel) {
        throwTraineeLevelAttributeSetupError();
    }
    throw new Error(`Failed to create trainee. ${attemptErrors.join(' | ')}`);
}
async function updateTraineeWithFallback(traineeId, payload, programId) {
    const levelKey = payload.trainee_level ? assertValidTraineeLevel(payload.trainee_level) : '';
    const candidates = buildTraineePayloadCandidates(payload, programId);
    const attemptErrors = [];
    let sawUnknownLevel = false;
    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        try {
            const doc = await databases.updateDocument(DB_ID, COLLECTIONS.TRAINEES, traineeId, candidate);
            if (levelKey && !responseHasTraineeLevel(doc)) {
                throwTraineeLevelAttributeSetupError();
            }
            return doc;
        }
        catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (isUnknownTraineeLevelAttributeError(msg)) {
                sawUnknownLevel = true;
                attemptErrors.push(`Attempt ${i + 1}: ${msg}`);
                continue;
            }
            if (isUnknownConsentDateAttributeError(msg)) {
                attemptErrors.push(`Attempt ${i + 1}: ${msg}`);
                continue;
            }
            if (msg.includes('Participant level was not saved')) {
                throw error;
            }
            attemptErrors.push(`Attempt ${i + 1}: ${msg}`);
        }
    }
    if (levelKey && sawUnknownLevel) {
        throwTraineeLevelAttributeSetupError();
    }
    throw new Error(`Failed to update trainee. ${attemptErrors.join(' | ')}`);
}
export default function TraineesPage() {
    const { isAdmin, isManager } = useAuth();
    const [trainees, setTrainees] = useState([]);
    const [programs, setPrograms] = useState([]);
    const [trainers, setTrainers] = useState([]);
    const [isProgramsLoading, setIsProgramsLoading] = useState(false);
    const [isLoading, setIsLoading] = useState(true);
    const [showDialog, setShowDialog] = useState(false);
    const [selectedTrainee, setSelectedTrainee] = useState(null);
    const [pendingDelete, setPendingDelete] = useState(null);
    const [deleteBusy, setDeleteBusy] = useState(false);
    const pendingDeleteRef = useRef(null);
    const [enrollmentRows, setEnrollmentRows] = useState([]);
    const [filters, setFilters] = useState({
        query: '',
        status: 'all',
        gender: 'all',
        course: 'all',
        traineeLevel: 'all',
        programId: 'all',
        district: '',
    });
    const fetchSeqRef = useRef(0);
    useEffect(() => {
        fetchTrainees();
    }, []);
    const fetchPrograms = async () => {
        setIsProgramsLoading(true);
        if (!databases || !DB_ID || !COLLECTIONS.PROGRAMS) {
            toast({
                title: 'Courses not configured',
                description: 'Set NEXT_PUBLIC_APPWRITE_PROGRAMS_COLLECTION_ID in your environment.',
                variant: 'destructive',
            });
            setIsProgramsLoading(false);
            return [];
        }
        try {
            return await fetchAllDocuments(databases, DB_ID, COLLECTIONS.PROGRAMS);
        }
        catch (error) {
            console.error('Error fetching programs for trainee form:', error);
            toast({
                title: `Unable to load ${COURSE_MODULE_LABELS.modulePlural}`,
                description: error instanceof Error ? error.message : `Could not load ${COURSE_MODULE_LABELS.modulePlural} for enrollment.`,
                variant: 'destructive',
            });
            return [];
        }
        finally {
            setIsProgramsLoading(false);
        }
    };
    const fetchTrainers = async () => {
        if (!databases || !DB_ID || !COLLECTIONS.TRAINERS)
            return [];
        try {
            return await fetchAllDocuments(databases, DB_ID, COLLECTIONS.TRAINERS);
        }
        catch (error) {
            console.error('Error fetching trainers for trainees:', error);
            return [];
        }
    };
    const fetchTrainees = async () => {
        const seq = ++fetchSeqRef.current;
        try {
            setIsLoading(true);
            if (!databases || !DB_ID || !COLLECTIONS.TRAINEES) {
                throw new Error('Trainees collection is not configured. Check your Appwrite environment variables.');
            }
            const traineeDocs = await fetchAllDocuments(databases, DB_ID, COLLECTIONS.TRAINEES);
            if (seq !== fetchSeqRef.current)
                return;
            if (traineeDocs.length === 0) {
                const hasTrainees = await collectionAppearsNonEmpty(databases, DB_ID, COLLECTIONS.TRAINEES);
                if (seq !== fetchSeqRef.current)
                    return;
                if (hasTrainees) {
                    throw new Error('Trainee list did not load completely. Please use Refresh or reload the page.');
                }
            }
            const [programDocs, enrollmentDocs, trainerDocs] = await Promise.all([
                COLLECTIONS.PROGRAMS
                    ? fetchAllDocuments(databases, DB_ID, COLLECTIONS.PROGRAMS).catch(() => null)
                    : Promise.resolve(null),
                fetchCollectionOrEmpty(databases, DB_ID, COLLECTIONS.ENROLLMENTS),
                COLLECTIONS.TRAINERS
                    ? fetchAllDocuments(databases, DB_ID, COLLECTIONS.TRAINERS).catch(() => null)
                    : Promise.resolve(null),
            ]);
            if (seq !== fetchSeqRef.current)
                return;
            if (programDocs)
            setPrograms(programDocs);
            if (trainerDocs)
                setTrainers(trainerDocs);
            const trainerById = buildTrainerNameById(trainerDocs || trainers);
            setEnrollmentRows(enrollmentDocs);
            const enrollmentListsByTrainee = buildEnrollmentsByTrainee(enrollmentDocs);
            const programByIdSnapshot = Object.fromEntries((programDocs || programs).map((p) => [p.$id, p]));
            const resolveProgramTitle = (programId) => {
                const prog = programByIdSnapshot[programId];
                return prog?.title || prog?.name || prog?.program_name || '';
            };
            const mappedTrainees = traineeDocs.map((t) => {
                const merged = mergeTraineeWithEnrollment(enrollmentListsByTrainee, t);
                const programNames = (merged.program_ids || [])
                    .map((pid) => resolveProgramTitle(pid))
                    .filter(Boolean);
                const prog = programByIdSnapshot[merged.program_id];
                const trainerId = prog ? getTrainerIdFromProgram(prog) : '';
                return {
                    ...merged,
                    trainee_level: getTraineeLevelFromDoc(t),
                    trainee_level_label: getTraineeLevelLabel(getTraineeLevelFromDoc(t)),
                    program_name: programNames.length > 0
                        ? programNames.join(', ')
                        : (t.program && typeof t.program === 'object' ? getProgramLabel(t.program) : ''),
                    program_names: programNames,
                    trainer_id: trainerId,
                    trainer_name: prog ? resolveTrainerDisplayName(prog, trainerById) : '',
                };
            });
            setTrainees(mappedTrainees);
        }
        catch (error) {
            console.error('Error fetching trainees:', error);
            toast({
                title: 'Unable to load trainees',
                description: error instanceof Error ? error.message : 'Please verify Appwrite configuration.',
                variant: 'destructive',
            });
        }
        finally {
            if (seq === fetchSeqRef.current)
            setIsLoading(false);
        }
    };
    const handleAddTrainee = () => {
        setSelectedTrainee(null);
        setShowDialog(true);
    };
    const handleEditTrainee = (trainee) => {
        const ids = getProgramIdsFromTrainee(trainee);
        const dialogProgramId = filters.programId !== 'all' && ids.includes(filters.programId)
            ? filters.programId
            : resolveTraineeDialogProgramId(trainee);
        setSelectedTrainee({ ...trainee, _dialogProgramId: dialogProgramId });
        setShowDialog(true);
    };
    useEffect(() => {
        if (!showDialog)
            return;
        Promise.all([fetchPrograms(), fetchTrainers()]).then(([programDocs, trainerDocs]) => {
            setPrograms(programDocs);
            setTrainers(trainerDocs);
        });
    }, [showDialog]);
    const resolveEnrollmentRemovalProgramIdForDialog = (trainee, programFilterId) => resolveEnrollmentRemovalProgramId(trainee, programFilterId, enrollmentRows);
    const handleDeleteTrainee = (trainee) => {
        pendingDeleteRef.current = trainee;
        setPendingDelete({ trainee });
    };
    const confirmDeleteTraineeEntirely = async (traineeArg) => {
        const trainee = traineeArg || pendingDeleteRef.current || pendingDelete?.trainee;
        if (!trainee)
            return;
        const traineeId = documentStableId(trainee);
        setDeleteBusy(true);
        try {
            if (COLLECTIONS.ENROLLMENTS) {
                await deleteEnrollmentsForTrainee(databases, DB_ID, COLLECTIONS.ENROLLMENTS, traineeId, enrollmentRows);
            }
            await databases.deleteDocument(DB_ID, COLLECTIONS.TRAINEES, traineeId);
            setTrainees(trainees.filter((t) => t.$id !== traineeId));
            setEnrollmentRows((rows) => rows.filter((row) => getEnrollmentTraineeId(row) !== traineeId));
            toast({
                title: 'Trainee deleted',
                description: 'The trainee record and all course enrollments were removed.',
            });
        }
        catch (error) {
            console.error('Error deleting trainee:', error);
            toast({
                title: 'Delete failed',
                description: error instanceof Error ? error.message : 'Could not delete trainee.',
                variant: 'destructive',
            });
        }
        finally {
            setDeleteBusy(false);
            pendingDeleteRef.current = null;
            setPendingDelete(null);
        }
    };
    const confirmRemoveFromCourse = async (traineeArg, removalProgramIdArg) => {
        const trainee = traineeArg || pendingDeleteRef.current || pendingDelete?.trainee;
        if (!trainee)
            return;
        const traineeId = documentStableId(trainee);
        const programId = String(
            removalProgramIdArg
            || resolveEnrollmentRemovalProgramId(trainee, filters.programId, enrollmentRows)
            || '',
        ).trim();
        if (!programId || !COLLECTIONS.ENROLLMENTS) {
            await confirmDeleteTraineeEntirely(trainee);
            return;
        }
        const courseTitle = programs.find((p) => p.$id === programId)?.title
            || programs.find((p) => p.$id === programId)?.name
            || programId;
        setDeleteBusy(true);
        try {
            const freshEnrollmentRows = await fetchCollectionOrEmpty(databases, DB_ID, COLLECTIONS.ENROLLMENTS);
            const hadEnrollmentRow = Boolean(findEnrollmentRow(freshEnrollmentRows, traineeId, programId));
            const deletedEnrollment = await deleteEnrollmentForTraineeProgram(
                databases,
                DB_ID,
                COLLECTIONS.ENROLLMENTS,
                traineeId,
                programId,
                freshEnrollmentRows,
            );
            const enrollmentRowsAfterDelete = freshEnrollmentRows.filter((row) => !(
                getEnrollmentTraineeId(row) === traineeId
                && getEnrollmentProgramId(row) === programId
            ));
            const { traineeSansRemoved, remainingIds } = buildTraineeAfterCourseRemoval(
                trainee,
                programId,
                deletedEnrollment ? enrollmentRowsAfterDelete : freshEnrollmentRows,
            );
            const legacyProgramId = String(trainee.program_id || trainee.programId || '').trim();
            const removedLegacyOnly = !hadEnrollmentRow && legacyProgramId === programId;
            if (!deletedEnrollment && !removedLegacyOnly) {
                throw new Error(`Could not find an enrollment row for "${courseTitle}". Refresh the page and try again.`);
            }
            if (remainingIds.length > 0) {
                const remainingEnrollments = (traineeSansRemoved.enrollments || []).filter((e) => e?.programId);
                const nextProgramId = pickNextProgramIdAfterRemoval(remainingIds, remainingEnrollments, programId);
                if (!nextProgramId) {
                    throw new Error('Could not determine the trainee\'s remaining course.');
                }
                await updateTraineeProgramIdOnly(traineeId, nextProgramId);
                setEnrollmentRows(enrollmentRowsAfterDelete);
                await fetchTrainees();
                toast({
                    title: 'Removed from course',
                    description: `${trainee.name} was removed from "${courseTitle}" but remains enrolled in their other course(s).`,
                });
            }
            else {
                await databases.deleteDocument(DB_ID, COLLECTIONS.TRAINEES, traineeId);
                setTrainees((list) => list.filter((t) => t.$id !== traineeId));
                setEnrollmentRows((rows) => rows.filter((row) => getEnrollmentTraineeId(row) !== traineeId));
                toast({
                    title: 'Trainee deleted',
                    description: `That was their only course. The trainee record was removed.`,
                });
            }
        }
        catch (error) {
            console.error('Error removing trainee from course:', error);
            toast({
                title: 'Remove from course failed',
                description: error instanceof Error ? error.message : 'Could not update enrollments.',
                variant: 'destructive',
            });
        }
        finally {
            setDeleteBusy(false);
            pendingDeleteRef.current = null;
            setPendingDelete(null);
        }
    };
    const programById = useMemo(() => Object.fromEntries(programs.map((p) => [p.$id, { ...p, course: getCourseKeyFromProgram(p) }])), [programs]);
    const handleSaveTrainee = async (data) => {
        try {
            if (!databases || !DB_ID || !COLLECTIONS.TRAINEES) {
                throw new Error('Trainees collection is not configured. Check your Appwrite environment variables.');
            }
            const payload = sanitizeTraineePayload(data);
            payload.gender = payload.gender === 'Female' ? 'Female' : 'Male';
            const { program_id, status: enrollmentStatus, trainee_level: enrollmentLevel, ...traineePayload } = payload;
            if (!program_id) {
                throw new Error(`Please select a ${COURSE_MODULE_LABELS.moduleSingular} for this trainee.`);
            }
            const useEnrollments = Boolean(COLLECTIONS.ENROLLMENTS);
            const buildDocumentPayload = (person, isEdit) => {
                const doc = { ...traineePayload };
                const personProgramIds = person ? getProgramIdsFromTrainee(person) : [];
                const multiCourse = useEnrollments && personProgramIds.length > 1;
                const addingSecondCourse = useEnrollments && person && !isEdit && personProgramIds.length > 0
                    && !personProgramIds.includes(program_id);
                if (!multiCourse && !addingSecondCourse) {
                    doc.status = enrollmentStatus || TraineeStatus.ENROLLED;
                    if (enrollmentLevel)
                        doc.trainee_level = enrollmentLevel;
                }
                let programIdForDocument = program_id;
                if (isEdit && multiCourse) {
                    programIdForDocument = pickPrimaryProgramId(
                        person?.enrollments || [],
                        String(person?.program_id || personProgramIds[0] || '').trim(),
                    );
                }
                else if (addingSecondCourse) {
                    programIdForDocument = pickPrimaryProgramId(
                        person?.enrollments || [],
                        String(person?.program_id || personProgramIds[0] || '').trim(),
                    );
                }
                return { traineeDocumentPayload: doc, programIdForDocument };
            };
            const normalizedEmail = String(traineePayload.email || '').trim().toLowerCase();
            const normalizedPhone = String(traineePayload.phone || '').trim();
            const selectedId = documentStableId(selectedTrainee);
            const existingPerson = trainees.find((t) => {
                if (selectedTrainee && documentStableId(t) === selectedId)
                    return false;
                const sameEmail = normalizedEmail &&
                    String(t.email || '').trim().toLowerCase() === normalizedEmail;
                const samePhone = normalizedPhone &&
                    phonesAreEquivalent(t.phone, normalizedPhone);
                return sameEmail || samePhone;
            });
            if (!selectedTrainee && existingPerson && traineeAlreadyOnProgram(existingPerson, program_id, enrollmentRows)) {
                throw new Error(`This participant is already enrolled in the selected ${COURSE_MODULE_LABELS.moduleSingular}.`);
            }
            const persistEnrollment = async (traineeId) => {
                if (!useEnrollments || !traineeId)
                    return;
                await upsertTraineeEnrollment(
                    databases,
                    DB_ID,
                    COLLECTIONS.ENROLLMENTS,
                    traineeId,
                    program_id,
                    enrollmentStatus || TraineeStatus.ENROLLED,
                    enrollmentLevel || '',
                    enrollmentRows,
                );
            };
            let savedTraineeId = '';
            let wasReturningEnrollment = false;
            if (selectedTrainee) {
                const updateId = String(selectedTrainee.$id || selectedTrainee.documentId || selectedId).trim();
                savedTraineeId = updateId;
                const { traineeDocumentPayload, programIdForDocument } = buildDocumentPayload(selectedTrainee, true);
                await updateTraineeWithFallback(updateId, traineeDocumentPayload, programIdForDocument);
                await persistEnrollment(updateId);
            }
            else if (existingPerson) {
                wasReturningEnrollment = true;
                savedTraineeId = documentStableId(existingPerson);
                const { traineeDocumentPayload, programIdForDocument } = buildDocumentPayload(existingPerson, false);
                await updateTraineeWithFallback(savedTraineeId, traineeDocumentPayload, programIdForDocument);
                await persistEnrollment(savedTraineeId);
            }
            else {
                const { traineeDocumentPayload, programIdForDocument } = buildDocumentPayload(null, false);
                const response = await createTraineeWithFallback(traineeDocumentPayload, programIdForDocument);
                savedTraineeId = documentStableId(response);
                await persistEnrollment(savedTraineeId);
            }
            await fetchTrainees();
            setShowDialog(false);
            setSelectedTrainee(null);
            toast({
                title: wasReturningEnrollment
                    ? 'Enrolled in course'
                    : (selectedTrainee ? 'Trainee updated' : 'Trainee added'),
                description: wasReturningEnrollment
                    ? `Existing participant enrolled in the selected ${COURSE_MODULE_LABELS.moduleSingular}.`
                    : (selectedTrainee
                    ? 'Changes were saved successfully.'
                        : 'New trainee record created successfully.'),
            });
        }
        catch (error) {
            console.error('Error saving trainee:', error);
            let message = error instanceof Error ? error.message : 'Failed to save trainee.';
            if (typeof message === 'string' && message.includes('Unknown attribute: "program_id"')) {
                message = 'Add a "program_id" attribute in the trainees collection (String or Relationship to courses), then try again.';
            }
            toast({
                title: 'Save failed',
                description: message,
                variant: 'destructive',
            });
            throw error;
        }
    };
    const courseMap = useMemo(() => Object.fromEntries(programs.map((p) => [p.$id, getTraineeCourseLabel({ program_id: p.$id }, programById)])), [programs, programById]);
    const filteredTrainees = useMemo(() => {
        const statusBucket = (s) => {
            const v = String(s || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
            if (v === 'active')
                return 'in_progress';
            return v;
        };
        return trainees.filter((t) => {
            const q = filters.query.trim().toLowerCase();
            const matchesQuery = !q
                || String(t.name || '').toLowerCase().includes(q)
                || String(t.email || '').toLowerCase().includes(q)
                || String(t.phone || '').toLowerCase().includes(q);
            const rowStatus = getTraineeStatusForProgram(t, filters.programId);
            const matchesStatus = filters.status === 'all' || statusBucket(rowStatus) === statusBucket(filters.status);
            const matchesGender = filters.gender === 'all' || String(t.gender || '').toLowerCase() === filters.gender;
            const traineeProgramIds = Array.isArray(t.program_ids) && t.program_ids.length > 0
                ? t.program_ids.map((id) => String(id).trim()).filter(Boolean)
                : [String(t.program_id || '').trim()].filter(Boolean);
            const matchesProgram = filters.programId === 'all' || traineeProgramIds.includes(filters.programId);
            const matchesCourse = filters.course === 'all' || filters.course === '' || filters.course == null
                ? true
                : traineeProgramIds.some((pid) => traineeMatchesCourseFilter({ program_id: pid }, filters.course, programById));
            const matchesLevel = filters.traineeLevel === 'all'
                || getTraineeLevelForProgram(t, filters.programId) === filters.traineeLevel;
            const districtNeedle = filters.district.trim().toLowerCase();
            const matchesDistrict = !districtNeedle || String(t.district || '').toLowerCase().includes(districtNeedle);
            return matchesQuery && matchesStatus && matchesGender && matchesCourse && matchesLevel && matchesProgram && matchesDistrict;
        });
    }, [trainees, filters, programById]);
    return (<div className="p-4 sm:p-6 lg:p-8">
      <div className="mb-6 flex flex-col gap-4 sm:mb-8 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-gray-900 sm:text-3xl lg:text-4xl">Trainees</h1>
          <p className="mt-2 text-gray-600">Manage training course participants</p>
        </div>
        <div className="flex flex-wrap gap-2 sm:gap-3">
          <Button type="button" variant="outline" className="flex-1 sm:flex-none" onClick={() => fetchTrainees()} disabled={isLoading}>
            <RefreshCcw className={`mr-2 h-4 w-4 ${isLoading ? 'animate-spin' : ''}`}/>
            Refresh
          </Button>
          {isAdmin && (<>
              <Link href="/dashboard/trainees/import" className="min-w-0 flex-1 sm:flex-none">
                <Button className="w-full sm:w-auto">
                  <Upload className="mr-2 h-4 w-4"/>
                  Import CSV
                </Button>
              </Link>
              <Button className="flex-1 sm:flex-none" onClick={handleAddTrainee}>
                <Plus className="mr-2 h-4 w-4"/>
                Add Trainee
              </Button>
            </>)}
        </div>
      </div>
      <Card className="mb-6 p-4 sm:p-5">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          <div className="min-w-0 space-y-2 sm:col-span-2 2xl:col-span-2">
            <Label>Search</Label>
            <Input placeholder="Search by name, email or phone" value={filters.query} onChange={(e) => setFilters((prev) => ({ ...prev, query: e.target.value }))}/>
          </div>
          <div className="min-w-0 space-y-2">
            <Label>Status</Label>
            <Select value={filters.status} onValueChange={(value) => setFilters((prev) => ({ ...prev, status: value }))}>
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="enrolled">Currently Enrolled</SelectItem>
                <SelectItem value="in_progress">In Progress</SelectItem>
                <SelectItem value="completed">Completed</SelectItem>
                <SelectItem value="dropped">Dropped</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0 space-y-2">
            <Label>Gender</Label>
            <Select value={filters.gender} onValueChange={(value) => setFilters((prev) => ({ ...prev, gender: value }))}>
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All genders</SelectItem>
                <SelectItem value="male">Male</SelectItem>
                <SelectItem value="female">Female</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0 space-y-2 sm:col-span-2 2xl:col-span-2">
            <Label>{COURSE_MODULE_LABELS.categoryFilterLabel}</Label>
            <Select value={filters.course} onValueChange={(value) => setFilters((prev) => ({ ...prev, course: value }))}>
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {getCourseFilterSelectOptions().map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0 space-y-2">
            <Label>Level</Label>
            <Select value={filters.traineeLevel} onValueChange={(value) => setFilters((prev) => ({ ...prev, traineeLevel: value }))}>
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {getTraineeLevelFilterSelectOptions().map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0 space-y-2 sm:col-span-2 lg:col-span-2 2xl:col-span-2">
            <Label>{COURSE_MODULE_LABELS.enrollmentLabel}</Label>
            <Select value={filters.programId} onValueChange={(value) => setFilters((prev) => ({ ...prev, programId: value }))}>
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{COURSE_MODULE_LABELS.filterAll}</SelectItem>
                {programs.map((p) => (<SelectItem key={p.$id} value={p.$id}>{p.title || p.name || 'Untitled'}</SelectItem>))}
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0 space-y-2">
            <Label>District</Label>
            <Input className="w-full" placeholder="Filter district" value={filters.district} onChange={(e) => setFilters((prev) => ({ ...prev, district: e.target.value }))}/>
          </div>
        </div>
      </Card>

      {/* Trainees Table */}
      <Card>
        <TraineeTable trainees={filteredTrainees} isLoading={isLoading} onEdit={isAdmin ? handleEditTrainee : undefined} onDelete={isAdmin ? handleDeleteTrainee : undefined} isAdmin={isAdmin} programFilterId={filters.programId} programMap={Object.fromEntries(programs.map((p) => [p.$id, p.title || p.name || p.program_name || '']))} courseMap={courseMap} paginationResetKey={JSON.stringify(filters)}/>
      </Card>

      {/* Add/Edit Dialog */}
      {isAdmin && (<TraineeDialog open={showDialog} onOpenChange={setShowDialog} trainee={selectedTrainee} onSave={handleSaveTrainee} programs={programs} isProgramsLoading={isProgramsLoading} programMap={Object.fromEntries(programs.map((p) => [p.$id, p.title || p.name || '']))}/>)}
      <AlertDialog open={!!pendingDelete?.trainee} onOpenChange={(open) => {
            if (!open && !deleteBusy) {
                pendingDeleteRef.current = null;
                setPendingDelete(null);
            }
        }}>
        <AlertDialogContent className="border-[#047857]/25">
          {(() => {
            const trainee = pendingDelete?.trainee;
            const linkedProgramIds = trainee ? getLinkedProgramIdsForTrainee(trainee, enrollmentRows) : [];
            const removalProgramId = trainee ? resolveEnrollmentRemovalProgramIdForDialog(trainee, filters.programId) : '';
            const multiCourse = trainee ? traineeHasMultipleCourses(trainee, enrollmentRows) : false;
            const canRemoveFromCourseOnly = Boolean(COLLECTIONS.ENROLLMENTS && multiCourse && removalProgramId);
            const removalCourseTitle = programs.find((p) => p.$id === removalProgramId)?.title
                || programs.find((p) => p.$id === removalProgramId)?.name
                || removalProgramId;
            if (canRemoveFromCourseOnly) {
                return (<>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Remove from course or delete person?</AlertDialogTitle>
                    <AlertDialogDescription>
                      <span className="font-medium text-slate-800">{trainee?.name}</span> is linked to {linkedProgramIds.length} courses.
                      {' '}Remove them from <span className="font-medium text-slate-800">&quot;{removalCourseTitle}&quot;</span> only
                      {filters.programId !== 'all'
                        ? ' (matches your course filter)'
                        : ''}
                      {' '}and they will stay on their other course(s). Or delete their entire profile and all enrollments.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter className="flex-col gap-2 sm:flex-row sm:flex-wrap">
                    <AlertDialogCancel disabled={deleteBusy} className="border-[#ff8829] text-[#b45309] hover:bg-[#fff4eb] hover:text-[#9a3f05]">Cancel</AlertDialogCancel>
                    <Button
                      type="button"
                      disabled={deleteBusy}
                      className="bg-[#047857] text-white hover:bg-[#036349]"
                      onClick={() => void confirmRemoveFromCourse(trainee, removalProgramId)}
                    >
                      {deleteBusy ? 'Removing…' : 'Remove from this course'}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={deleteBusy}
                      onClick={() => void confirmDeleteTraineeEntirely(trainee)}
                    >
                      Delete trainee entirely
                    </Button>
                  </AlertDialogFooter>
                </>);
            }
            return (<>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete trainee?</AlertDialogTitle>
            <AlertDialogDescription>
                  This will permanently remove <span className="font-medium text-slate-800">{trainee?.name}</span>
                  {linkedProgramIds.length > 0 ? ' and their course enrollment(s)' : ''}. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
                <AlertDialogCancel disabled={deleteBusy} className="border-[#ff8829] text-[#b45309] hover:bg-[#fff4eb] hover:text-[#9a3f05]">Cancel</AlertDialogCancel>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={deleteBusy}
                  onClick={() => void confirmDeleteTraineeEntirely(trainee)}
                >
                  {deleteBusy ? 'Deleting…' : 'Delete'}
                </Button>
          </AlertDialogFooter>
            </>);
          })()}
        </AlertDialogContent>
      </AlertDialog>
    </div>);
}
