import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, AlertCircle, CalendarDays, Camera, Clock3, CreditCard, IdCard, LoaderCircle, PackageCheck, QrCode, Search, Smartphone, UserRound, Users, X } from 'lucide-react';
import { Html5Qrcode } from 'html5-qrcode';
import { beneficiaryApi } from '../services/api';
import { API_ORIGIN } from '../config/api';

const formatDate = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' });
};

const formatMoney = (value) => `₱${Number(value || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`;

const profilePictureUrl = (path) => {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_ORIGIN}/${String(path).replace(/^\/+/, '')}`;
};

function EmptyState({ children }) {
  return <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">{children}</p>;
}

function SectionCard({ icon: Icon, title, subtitle, children }) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex items-start gap-3">
        <span className="rounded-xl bg-blue-50 p-2 text-blue-700"><Icon className="h-5 w-5" /></span>
        <div>
          <h2 className="font-bold text-slate-900">{title}</h2>
          {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

function SectionError({ message }) {
  return <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">Hindi na-load ang bahaging ito: {message}</p>;
}

export default function BeneficiaryRfidScannerPage() {
  const [code, setCode] = useState('');
  const [beneficiary, setBeneficiary] = useState(null);
  const [details, setDetails] = useState({ attendance: null, distributions: null, enrollments: null });
  const [detailErrors, setDetailErrors] = useState({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState('');
  const scannerRef = useRef(null);
  const inputRef = useRef(null);
  const scanLockRef = useRef(false);

  const lookupBeneficiary = useCallback(async (rawCode) => {
    const cleanCode = String(rawCode || '').trim();
    if (!cleanCode || scanLockRef.current) return;

    scanLockRef.current = true;
    setCode(cleanCode);
    setLoading(true);
    setError('');
    setBeneficiary(null);
    setDetails({ attendance: null, distributions: null, enrollments: null });
    setDetailErrors({});

    try {
      const lookupResponse = await beneficiaryApi.scannerLookup(cleanCode);
      const foundBeneficiary = lookupResponse.data?.data;
      if (!foundBeneficiary?.id) throw new Error('Hindi makuha ang detalye ng benepisyaryo.');
      setBeneficiary(foundBeneficiary);

      const results = await Promise.allSettled([
        beneficiaryApi.getAttendance(foundBeneficiary.id),
        beneficiaryApi.getDistributions(foundBeneficiary.id),
        beneficiaryApi.getEnrollments(foundBeneficiary.id),
      ]);
      const keys = ['attendance', 'distributions', 'enrollments'];
      const nextDetails = {};
      const nextErrors = {};
      results.forEach((result, index) => {
        const key = keys[index];
        if (result.status === 'fulfilled') nextDetails[key] = result.value.data?.data || {};
        else nextErrors[key] = result.reason?.response?.data?.message || result.reason?.message || 'Hindi makakonekta sa server.';
      });
      setDetails(nextDetails);
      setDetailErrors(nextErrors);
    } catch (lookupError) {
      if (lookupError.response?.status === 404) {
        setCode('');
      }
      setError(lookupError.response?.data?.message || lookupError.message || 'Hindi makita ang benepisyaryo.');
      inputRef.current?.focus();
    } finally {
      setLoading(false);
      window.setTimeout(() => { scanLockRef.current = false; }, 500);
    }
  }, []);

  const stopCamera = useCallback(async () => {
    const scanner = scannerRef.current;
    if (scanner) {
      try {
        if (scanner.isScanning) await scanner.stop();
        await scanner.clear();
      } catch (stopError) {
        console.warn('Could not stop beneficiary QR scanner:', stopError);
      }
      scannerRef.current = null;
    }
    setCameraActive(false);
  }, []);

  const startCamera = async () => {
    setCameraError('');
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setCameraError('Hindi available ang camera sa browser na ito. Gamitin ang RFID reader o ilagay ang ID sa field.');
      return;
    }
    try {
      setCameraActive(true);
      await new Promise((resolve) => window.setTimeout(resolve, 100));
      const scanner = new Html5Qrcode('beneficiary-rfid-qr-reader');
      scannerRef.current = scanner;
      await scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 240, height: 240 }, aspectRatio: 1 },
        async (decodedText) => {
          if (scanLockRef.current) return;
          await stopCamera();
          await lookupBeneficiary(decodedText);
        },
        () => {}
      );
    } catch (cameraStartError) {
      await stopCamera();
      setCameraError(cameraStartError.name === 'NotAllowedError'
        ? 'Payagan ang camera access sa browser settings para makapag-scan ng QR pass.'
        : cameraStartError.message || 'Hindi mabuksan ang camera scanner.');
    }
  };

  useEffect(() => () => {
    const scanner = scannerRef.current;
    if (scanner) {
      if (scanner.isScanning) scanner.stop().catch(() => {});
      scanner.clear().catch(() => {});
      scannerRef.current = null;
    }
  }, []);

  const attendance = details.attendance || {};
  const distributions = details.distributions || {};
  const enrollments = details.enrollments || {};
  const attendanceRecords = attendance.records || [];
  const distributionRecords = distributions.transactions || [];
  const enrollmentRecords = enrollments.enrollments || [];

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <div>
        <div className="mb-1 inline-flex items-center gap-2 rounded-full border border-blue-200 bg-blue-50 px-3 py-1 text-xs font-bold text-blue-800">
          <IdCard className="h-3.5 w-3.5" /> Beneficiary Identification
        </div>
        <h1 className="text-2xl font-black tracking-tight text-slate-900 sm:text-3xl">RFID Beneficiary Scanner</h1>
        <p className="mt-1 text-sm text-slate-600">I-tap ang RFID card o i-scan ang QR pass para makita ang pagkakakilanlan, natanggap na ayuda, attendance, at mga programang naka-enroll.</p>
      </div>

      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="mb-4 flex items-center gap-3">
          <span className="rounded-xl bg-blue-50 p-2.5 text-blue-700"><Smartphone className="h-5 w-5" /></span>
          <div>
            <h2 className="font-bold text-slate-900">Maghanap ng beneficiary</h2>
            <p className="text-xs text-slate-500">RFID reader, QR pass, beneficiary ID, o 4Ps household ID</p>
          </div>
        </div>

        <form onSubmit={(event) => { event.preventDefault(); lookupBeneficiary(code); }} className="flex flex-col gap-3 sm:flex-row">
          <div className="relative min-w-0 flex-1">
            <CreditCard className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              ref={inputRef}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              className="w-full rounded-xl border border-slate-300 py-3 pl-10 pr-3 text-sm outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
              placeholder="I-tap o ilagay ang RFID / QR / beneficiary ID"
              autoComplete="off"
              autoFocus
            />
          </div>
          <button type="submit" disabled={loading || !code.trim()} className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-700 px-5 py-3 text-sm font-bold text-white transition hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-50">
            {loading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
            {loading ? 'Hinahanap…' : 'Hanapin'}
          </button>
          <button type="button" onClick={cameraActive ? stopCamera : startCamera} className="inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 px-5 py-3 text-sm font-bold text-slate-700 transition hover:bg-slate-50">
            {cameraActive ? <X className="h-4 w-4" /> : <Camera className="h-4 w-4" />}
            {cameraActive ? 'Isara ang camera' : 'QR Camera'}
          </button>
        </form>

        {cameraActive && <div id="beneficiary-rfid-qr-reader" className="mx-auto mt-4 max-w-sm overflow-hidden rounded-xl" />}
        {cameraError && <p className="mt-3 flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-800"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{cameraError}</p>}
        {error && <p className="mt-3 flex items-start gap-2 rounded-xl bg-rose-50 p-3 text-sm text-rose-800"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{error}</p>}
      </section>

      {!beneficiary && !loading && (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-slate-500">
          <QrCode className="mx-auto mb-3 h-10 w-10 text-slate-300" />
          <p className="font-semibold">Wala pang na-scan na beneficiary</p>
          <p className="mt-1 text-sm">I-tap ang RFID card o gamitin ang QR camera para lumabas ang mga detalye.</p>
        </div>
      )}

      {beneficiary && (
        <div className="space-y-5">
          <section className="rounded-2xl border border-blue-100 bg-white p-5 shadow-sm sm:p-6">
            <div className="flex flex-col gap-5 sm:flex-row sm:items-start">
              {beneficiary.profile_picture ? (
                <img src={profilePictureUrl(beneficiary.profile_picture)} alt="Larawan ng beneficiary" className="h-24 w-24 rounded-2xl border border-slate-200 object-cover" />
              ) : (
                <div className="flex h-24 w-24 shrink-0 items-center justify-center rounded-2xl bg-blue-50 text-blue-700"><UserRound className="h-10 w-10" /></div>
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-2xl font-black text-slate-900">{[beneficiary.first_name, beneficiary.middle_name, beneficiary.last_name].filter(Boolean).join(' ')}</h2>
                  <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-800">{beneficiary.status}</span>
                </div>
                <p className="mt-1 text-sm font-semibold text-blue-800">{beneficiary.category || 'Beneficiary'}</p>
                <div className="mt-4 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                  <p><span className="text-slate-500">Beneficiary ID:</span> <strong className="font-mono text-slate-900">{beneficiary.beneficiary_id_code || beneficiary.household_id_number || '—'}</strong></p>
                  <p><span className="text-slate-500">Household ID:</span> <strong className="font-mono text-slate-900">{beneficiary.household_id_number || '—'}</strong></p>
                  <p><span className="text-slate-500">RFID:</span> <strong className="font-mono text-slate-900">{beneficiary.RFID_number || 'Walang nakatalagang RFID'}</strong></p>
                  <p><span className="text-slate-500">Barangay:</span> <strong className="text-slate-900">{beneficiary.Barangay?.barangay_name || '—'}</strong></p>
                  <p><span className="text-slate-500">Petsa ng kapanganakan:</span> <strong className="text-slate-900">{formatDate(beneficiary.birthdate)}</strong></p>
                  <p><span className="text-slate-500">Kasarian:</span> <strong className="text-slate-900">{beneficiary.sex || '—'}</strong></p>
                  <p><span className="text-slate-500">Civil status:</span> <strong className="text-slate-900">{beneficiary.civil_status || '—'}</strong></p>
                  <p><span className="text-slate-500">Contact:</span> <strong className="text-slate-900">{beneficiary.contact_number || '—'}</strong></p>
                  <p className="sm:col-span-2 lg:col-span-3"><span className="text-slate-500">Address:</span> <strong className="text-slate-900">{beneficiary.address || '—'}</strong></p>
                  <p><span className="text-slate-500">IP classification:</span> <strong className="text-slate-900">{beneficiary.ip_classification || '—'}</strong></p>
                  {beneficiary.type_of_disability && <p><span className="text-slate-500">Uri ng kapansanan:</span> <strong className="text-slate-900">{beneficiary.type_of_disability}</strong></p>}
                  {beneficiary.specific_disability && <p><span className="text-slate-500">Kondisyon:</span> <strong className="text-slate-900">{beneficiary.specific_disability}</strong></p>}
                  {beneficiary.disability_cause && <p><span className="text-slate-500">Sanhi:</span> <strong className="text-slate-900">{beneficiary.disability_cause}</strong></p>}
                </div>
              </div>
            </div>
          </section>

          <div className="grid gap-5 xl:grid-cols-3">
            <SectionCard icon={PackageCheck} title="Natanggap na Ayuda" subtitle="Opisyal na distribution at assistance records">
              {detailErrors.distributions ? <SectionError message={detailErrors.distributions} /> : (
                <>
                  <div className="mb-4 grid grid-cols-2 gap-2">
                    <div className="rounded-xl bg-emerald-50 p-3"><p className="text-xs text-emerald-700">Na-release</p><p className="text-xl font-black text-emerald-800">{distributions.stats?.released_count || 0}</p></div>
                    <div className="rounded-xl bg-blue-50 p-3"><p className="text-xs text-blue-700">Kabuuang halaga</p><p className="text-lg font-black text-blue-800">{formatMoney(distributions.stats?.total_amount_claimed)}</p></div>
                  </div>
                  {distributionRecords.length ? <div className="max-h-80 space-y-2 overflow-y-auto">
                    {distributionRecords.map((record) => (
                      <div key={record.id} className="rounded-xl border border-slate-100 p-3">
                        <div className="flex items-start justify-between gap-2">
                          <div><p className="text-sm font-bold text-slate-900">{record.Event?.title || record.Event?.Program?.name || 'Distribution / ayuda'}</p><p className="mt-1 text-xs text-slate-500">{formatDate(record.released_at || record.created_at)}</p></div>
                          <span className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-bold ${record.status === 'released' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>{record.status === 'released' ? 'Natanggap' : record.status}</span>
                        </div>
                        <p className="mt-2 text-sm font-semibold text-slate-700">{formatMoney(Number(record.amount || 0) + Number(record.retro_amount || 0))}{record.Event?.Program?.name ? ` · ${record.Event.Program.name}` : ''}</p>
                      </div>
                    ))}
                  </div> : <EmptyState>Wala pang naitalang ayuda o distribution.</EmptyState>}
                </>
              )}
            </SectionCard>

            <SectionCard icon={CalendarDays} title="Attendance" subtitle="Mga pulong at announcement na may attendance">
              {detailErrors.attendance ? <SectionError message={detailErrors.attendance} /> : (
                <>
                  <div className="mb-4 grid grid-cols-3 gap-2">
                    <div className="rounded-xl bg-emerald-50 p-3 text-center"><p className="text-xs text-emerald-700">Present</p><p className="text-xl font-black text-emerald-800">{attendance.stats?.present_count || 0}</p></div>
                    <div className="rounded-xl bg-rose-50 p-3 text-center"><p className="text-xs text-rose-700">Absent</p><p className="text-xl font-black text-rose-800">{attendance.stats?.absent_count || 0}</p></div>
                    <div className="rounded-xl bg-amber-50 p-3 text-center"><p className="text-xs text-amber-700">Pending</p><p className="text-xl font-black text-amber-800">{attendance.stats?.pending_count || 0}</p></div>
                  </div>
                  {attendanceRecords.length ? <div className="max-h-80 space-y-2 overflow-y-auto">
                    {attendanceRecords.map((record) => (
                      <div key={record.id} className="rounded-xl border border-slate-100 p-3">
                        <div className="flex items-start justify-between gap-2"><p className="text-sm font-bold text-slate-900">{record.title || 'Meeting'}</p><span className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-bold ${record.attendance_status === 'Present' ? 'bg-emerald-100 text-emerald-800' : record.attendance_status === 'Absent' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'}`}>{record.attendance_status || 'Pending'}</span></div>
                        <p className="mt-1 flex items-center gap-1 text-xs text-slate-500"><Clock3 className="h-3 w-3" />{formatDate(record.event_date)}{record.event_time ? ` · ${record.event_time}` : ''}</p>
                      </div>
                    ))}
                  </div> : <EmptyState>Wala pang nakatalang attendance.</EmptyState>}
                </>
              )}
            </SectionCard>

            <SectionCard icon={Users} title="Mga Programang Enrolled" subtitle="Aktibo, completed, pending, o dating enrollment">
              {detailErrors.enrollments ? <SectionError message={detailErrors.enrollments} /> : enrollmentRecords.length ? (
                <div className="max-h-96 space-y-2 overflow-y-auto">
                  {enrollmentRecords.map((record) => {
                    const program = record.BenefitProgram || record.Program || {};
                    return (
                      <div key={record.id} className="rounded-xl border border-slate-100 p-3">
                        <div className="flex items-start justify-between gap-2"><p className="text-sm font-bold text-slate-900">{program.name || program.program_name || 'Program enrollment'}</p><span className="shrink-0 rounded-full bg-blue-50 px-2 py-1 text-[10px] font-bold capitalize text-blue-800">{record.status || '—'}</span></div>
                        <p className="mt-1 text-xs text-slate-500">{program.code ? `${program.code} · ` : ''}Enrolled: {formatDate(record.enrollment_date || record.created_at)}</p>
                      </div>
                    );
                  })}
                </div>
              ) : <EmptyState>Wala pang program enrollment na nakatala para sa beneficiary na ito.</EmptyState>}
            </SectionCard>
          </div>

          <p className="flex items-start gap-2 text-xs text-slate-500"><Activity className="mt-0.5 h-4 w-4 shrink-0" />Ipinapakita lamang ang aktuwal na records na naka-save sa BeneAid. Maaaring walang laman ang isang seksyon kung wala pang entry sa system.</p>
        </div>
      )}
    </div>
  );
}
