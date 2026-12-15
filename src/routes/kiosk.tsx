import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState, useEffect, useRef } from "react";
import { useAuth } from "@/lib/auth";
import { supabase } from "@/lib/supabase";
import { toast } from "sonner";
import { LogIn, LogOut, ChevronLeft, Users, Coffee, ArrowUpDown, GripVertical, Check, HeartHandshake, Building2, ScanFace } from "lucide-react";
import {
  DndContext, closestCenter, PointerSensor, TouchSensor, useSensor, useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext, verticalListSortingStrategy, useSortable, arrayMove,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { FaceVerifyScreen, FaceEnrollScreen, callFaceAuth } from "@/components/FaceFlow";

export const Route = createFileRoute("/kiosk")({
  head: () => ({ meta: [{ title: "出退勤 — ピタッと勤怠" }] }),
  component: KioskPage,
});

interface StaffMember {
  id: string;
  name: string;
  role: string;
  hourly_rate: number;
  wage_type: string | null;
  daily_rate: number | null;
  sort_order: number | null;
  store_id?: string | null;   // 所属店舗(本部の所属はnull)。まかないの確認は、所属店舗の設定で決める
}

interface HelpStore {
  id: string;
  name: string;
}

/** ヘルプの選択肢に出す「本部」(店舗ではない)の印 */
const HQ_HELP_ID = "__hq__";

/** 出勤中とみなす長さ(出勤から18時間)。サーバーの record_punch と同じ */
const OPEN_WINDOW_MS = 18 * 60 * 60 * 1000;

interface AttendanceLog {
  id: string;
  store_id?: string;
  date?: string;
  clock_in: string | null;
  clock_out: string | null;
  actual_cost: number | null;
  break_start: string | null;
  break_end: string | null;
}

function toDateStr(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// record_punch()と同じ営業日基準（JST・朝5時区切り）で「今日」を求める。
// 端末のOSタイムゾーン設定に依存しないよう、UTC基準で+9時間(JST)-5時間(営業日区切り)=+4時間して
// UTCゲッターで日付を取り出す。深夜0時〜朝5時に出勤した勤務は前日の営業日として記録されるため、
// この関数を使わずtoDateStr(new Date())のまま「今日」を求めると、その勤務が見つからず
// キオスク画面が出勤済みの状態を表示できない不具合になる。
function toBusinessDateStr(d: Date) {
  const shifted = new Date(d.getTime() + 4 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

function timeToMins(t: string): number {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

function breakMinsBetween(breakStart?: string | null, breakEnd?: string | null): number {
  if (!breakStart || !breakEnd) return 0;
  const bsMins = timeToMins(breakStart);
  let beMins = timeToMins(breakEnd);
  if (beMins < bsMins) beMins += 24 * 60;
  return Math.max(0, beMins - bsMins);
}

// 残業（1日8時間超、+25%）・深夜（22-翌5時、+25%）の割増賃金（重複部分は+50%）。
// 雇用形態を問わずすべての時給制スタッフに労働基準法上適用されるためロールによる区別はしない。
// priorWeeklyNormalMinutes: 同じ週（日曜起算）のこの日より前の日の「日8時間以内」時間の合計（分）。
// 積み上げが週40時間を超えた分も同様に残業として扱う（省略時は週次判定なし＝従来の日次のみ）
// 日給制（wageType==='daily'）は出勤した日は実働時間に関わらずdailyRateを固定で計上する
function calcCost(
  clockIn: string, clockOut: string, hourlyRate: number,
  breakStart?: string | null, breakEnd?: string | null, priorWeeklyNormalMinutes: number = 0,
  wageType?: string | null, dailyRate?: number | null,
) {
  if (wageType === "daily") return dailyRate ?? 0;

  const startMins = timeToMins(clockIn);
  let endMins = timeToMins(clockOut);
  if (endMins === startMins) return 0;   // 出勤と退勤が同じ時刻は、24時間勤務ではなく、打刻の間違い(0円)
  if (endMins < startMins) endMins += 24 * 60;

  const breakMins = breakMinsBetween(breakStart, breakEnd);
  const workMins = endMins - startMins - breakMins;

  const DAILY_OT_THRESHOLD = 8 * 60;
  const WEEKLY_OT_THRESHOLD = 40 * 60;
  const LATE_START = 22 * 60;

  let effectiveMins = 0;
  let weeklyAccum = priorWeeklyNormalMinutes;
  for (let elapsed = 0; elapsed < workMins; elapsed++) {
    const normalizedMin = (startMins + elapsed) % (24 * 60);
    const isLate = normalizedMin >= LATE_START || normalizedMin < 5 * 60;
    const isDailyOvertime = elapsed >= DAILY_OT_THRESHOLD;

    let isOvertime: boolean;
    if (isDailyOvertime) {
      isOvertime = true;
    } else {
      weeklyAccum += 1;
      isOvertime = weeklyAccum > WEEKLY_OT_THRESHOLD;
    }

    if (isOvertime && isLate) effectiveMins += 1.5;
    else if (isOvertime) effectiveMins += 1.25;
    else if (isLate) effectiveMins += 1.25;
    else effectiveMins += 1.0;
  }

  return Math.round((effectiveMins / 60) * hourlyRate);
}

// 日8時間以内の「通常」扱い分の実働時間（分）。週40時間判定の積み上げに使う
function dailyNormalMinutes(clockIn: string, clockOut: string, breakStart?: string | null, breakEnd?: string | null): number {
  const startMins = timeToMins(clockIn);
  let endMins = timeToMins(clockOut);
  if (endMins === startMins) return 0;   // 同じ時刻は、打刻の間違い(0分)
  if (endMins < startMins) endMins += 24 * 60;
  const workMins = Math.max(0, endMins - startMins - breakMinsBetween(breakStart, breakEnd));
  return Math.min(workMins, 8 * 60);
}

// dateを含む週（日曜起算）の日曜日の日付文字列（YYYY-MM-DD）を返す
function sundayOfWeek(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() - d.getDay());
  return toDateStr(d);
}

function KioskPage() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [now, setNow] = useState(new Date());
  const [staffList, setStaffList] = useState<StaffMember[]>([]);
  const [staffTodayLogs, setStaffTodayLogs] = useState<Record<string, { clock_in: string; clock_out: string | null; break_start: string | null; break_end: string | null }>>({});
  const [selectedStaff, setSelectedStaff] = useState<StaffMember | null>(null);
  const [todayLog, setTodayLog] = useState<AttendanceLog | null>(null);
  const [loading, setLoading] = useState(false);
  // 前回(18時間より前)の出勤のまま、退勤が記録されていない記録(店長に伝えてもらう)
  const [staleOpen, setStaleOpen] = useState<{ date: string; clock_in: string } | null>(null);
  // 打刻の状態を読み込めなかった(「出勤する」と誤って出さず、読み込み直してもらう)
  const [loadFailed, setLoadFailed] = useState(false);
  const [showStaffList, setShowStaffList] = useState(false);
  const [reorderMode, setReorderMode] = useState(false);
  const [savingOrder, setSavingOrder] = useState(false);

  /* ─ ヘルプ(応援)出勤 ─ */
  const [showHelpStoreList, setShowHelpStoreList] = useState(false);
  const [showHelpStaffList, setShowHelpStaffList] = useState(false);
  const [helpStores, setHelpStores] = useState<HelpStore[]>([]);
  const [helpStaffList, setHelpStaffList] = useState<StaffMember[]>([]);
  const [selectedHelpStore, setSelectedHelpStore] = useState<HelpStore | null>(null);
  const [loadingHelp, setLoadingHelp] = useState(false);
  const [helpBadge, setHelpBadge] = useState<string | null>(null);
  const [hasHelpStores, setHasHelpStores] = useState(false);
  const [hasHqStaff, setHasHqStaff] = useState(false);   // 店舗の端末のヘルプに「本部」を出すか(本部の従業員がいるときだけ)

  /* ─ ペア店舗への切替（例: ランチ=岩塚スリーバーグ / ディナー=Latanta岩塚）─
     ペアが設定された店舗でだけ、控えめな切替ボタンを出す。切替は保存せず、
     一定時間操作がなければ自動で自店舗に戻す（戻し忘れによる誤打刻を防ぐ） */
  const [pairStore, setPairStore] = useState<HelpStore | null>(null);
  const [activeStoreId, setActiveStoreId] = useState<string | null>(null); // null = 自店舗
  const storeId = activeStoreId ?? user?.storeId ?? null;
  const switchedToPair = !!activeStoreId && !!pairStore && activeStoreId === pairStore.id;
  const activeStoreName = switchedToPair ? pairStore!.name : user?.storeName;
  // 本部用の端末(店舗なしのキオスク)。勤怠は店舗ではなく企業に直接ひもづく。打刻は p_store_id=null で行う
  const isHq = !!user && user.role === "kiosk" && !user.storeId && !!user.enterpriseId;
  // いまの端末の範囲で絞る(店舗の端末=その店舗、本部の端末=店舗なし+同じ企業)
  const inScope = (q: any) => (isHq ? q.is("store_id", null).eq("enterprise_id", user!.enterpriseId) : q.eq("store_id", storeId));

  /* ─ 顔認証(店舗の設定で「顔認証を使う」をONにした店舗だけ) ─ */
  // 店舗の顔認証の設定。null = 読み込み中(読み込み中は打刻させない)
  const [faceEnabled, setFaceEnabled] = useState<boolean | null>(null);
  // 選んだ従業員の所属(店舗または本部)の顔認証の設定。所属で顔認証ONなら、この端末の設定がOFFでも、顔認証をする(所属で登録した顔データを使う)。null=確認中
  const [homeFace, setHomeFace] = useState<{ staffId: string; on: boolean } | null>(null);
  const [faceRegistered, setFaceRegistered] = useState<Set<string>>(new Set());
  // 選んだ従業員の顔認証の状態。ONの店舗では、ok か pending になるまで打刻のボタンを押せない
  //  checking=登録状況を確認中 / need-verify=顔認証が必要 / need-enroll=顔の登録が必要
  //  ok=顔認証できた / pending=顔を確認できないまま進める(店長の承認待ちとして記録する)
  const [faceStatus, setFaceStatus] = useState<{ staffId: string; status: "checking" | "need-verify" | "need-enroll" | "ok" | "pending" } | null>(null);
  // 画面いっぱいのカメラ(顔認証・顔の登録)を開いているか
  const [faceScreen, setFaceScreen] = useState<"verify" | "enroll" | null>(null);
  const homeFaceOn = selectedStaff && homeFace?.staffId === selectedStaff.id ? homeFace.on : null;
  // この人に顔認証が必要か(この端末の設定、または、この人の所属の設定がON)。確認中は、打刻させない
  const faceOn = faceEnabled === true || homeFaceOn === true;
  const faceUnknown = faceEnabled === null || (!!selectedStaff && faceEnabled === false && homeFaceOn === null);
  const currentFace = faceOn && selectedStaff && faceStatus?.staffId === selectedStaff.id ? faceStatus.status : null;
  const facePending = currentFace === "pending";
  // 打刻した直後の3秒の表示中は、もう一度押せないようにする
  const [punchLocked, setPunchLocked] = useState(false);
  const punchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // まかない有無の確認(店舗の設定「まかない有無の確認」のタイミングの打刻で、打刻の前に「あり/なし」を聞く。選ぶまで打刻しない)。金額は、この画面には出さない
  const [mealPrompt, setMealPrompt] = useState<{ action: "in" | "break_start" | "out" } | null>(null);
  const [mealBusy, setMealBusy] = useState(false);
  // いま選んでいる従業員(顔の確認の結果が遅れて返ったとき、別の人の画面を上書きしないため)
  const selectedIdRef = useRef<string | null>(null);
  const [selectSeq, setSelectSeq] = useState(0);   // 同じ人を選び直したときも、顔の確認をやり直すため
  const canPunch = !punchLocked && !faceUnknown && (!faceOn || currentFace === "ok" || currentFace === "pending");

  useEffect(() => {
    if (user && user.role !== 'kiosk') {
      navigate({ to: '/kiosk-login' });
    }
  }, [user, navigate]);

  useEffect(() => {
    setPairStore(null);
    setActiveStoreId(null);
    if (!user?.storeId || !user?.enterpriseId) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase.from("stores").select("kiosk_pair_store_id").eq("id", user.storeId).maybeSingle();
      const pairId = (data as any)?.kiosk_pair_store_id as string | null | undefined;
      if (cancelled || error || !pairId) return;
      const { data: pair } = await supabase.from("stores").select("id, name, enterprise_id").eq("id", pairId).maybeSingle();
      // 同じ企業の店舗のみ切替先として扱う
      if (!cancelled && pair && pair.enterprise_id === user.enterpriseId) setPairStore({ id: pair.id, name: pair.name });
    })();
    return () => { cancelled = true; };
  }, [user?.storeId, user?.enterpriseId]);

  useEffect(() => {
    if (!activeStoreId) return;
    const IDLE_MS = 10 * 60 * 1000;
    let timer = setTimeout(() => setActiveStoreId(null), IDLE_MS);
    const reset = () => { clearTimeout(timer); timer = setTimeout(() => setActiveStoreId(null), IDLE_MS); };
    const events = ["pointerdown", "keydown", "touchstart"];
    events.forEach((e) => window.addEventListener(e, reset));
    return () => { clearTimeout(timer); events.forEach((e) => window.removeEventListener(e, reset)); };
  }, [activeStoreId]);

  // チェーン店(同じ企業内に他店舗がある)場合のみヘルプボタンを表示する。単独店舗では出さない
  useEffect(() => {
    if (!user?.enterpriseId) { setHasHelpStores(false); setHasHqStaff(false); return; }
    let cancelled = false;
    (async () => {
      let storesQ = supabase.from("stores").select("id", { count: "exact", head: true }).eq("enterprise_id", user.enterpriseId);
      if (user.storeId) storesQ = storesQ.neq("id", user.storeId);
      const { count: storeCount } = await storesQ;
      let hq = 0;
      if (user.storeId) {
        const { count } = await (supabase.from("staff_members").select("id", { count: "exact", head: true }) as any)
          .eq("enterprise_id", user.enterpriseId).is("store_id", null).eq("status", "active")
          .not("role", "in", '("admin","owner","kiosk")');
        hq = count ?? 0;
      }
      if (cancelled) return;
      setHasHqStaff(hq > 0);
      setHasHelpStores((storeCount ?? 0) > 0 || hq > 0);
    })();
    return () => { cancelled = true; };
  }, [user?.enterpriseId, user?.storeId]);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  const loadStaffAndLogs = async () => {
    if (!storeId && !isHq) return;
    const today = toBusinessDateStr(new Date());
    try {
      const [{ data: members }, { data: logs }] = await Promise.all([
        inScope(supabase.from("staff_members").select("id, name, role, hourly_rate, wage_type, daily_rate, sort_order, store_id"))
          .eq("status", "active")
          .not("role", "in", '("admin","owner","kiosk")')
          .order("sort_order", { ascending: true, nullsFirst: false })
          .order("name"),
        inScope(supabase.from("attendance_logs").select("staff_id, clock_in, clock_out, break_start, break_end"))
          .eq("date", today).order("clock_in_recorded_at", { ascending: true }),
      ]);
      // 朝5時をまたいで出勤中の人(前の営業日の出勤で、18時間以内)も「出勤中」と表示する
      const { data: openLogs } = await inScope(supabase.from("attendance_logs").select("staff_id, clock_in, clock_out, break_start, break_end"))
        .is("clock_out", null).lt("date", today)
        .gt("clock_in_recorded_at", new Date(Date.now() - OPEN_WINDOW_MS).toISOString());
      setStaffList((members || []) as StaffMember[]);
      const logMap: Record<string, { clock_in: string; clock_out: string | null; break_start: string | null; break_end: string | null }> = {};
      for (const log of logs || []) {
        if (!log.clock_in) continue;
        const prev = logMap[log.staff_id];
        // 同じ日に複数の勤務(ランチとディナー等)がある場合は、出勤中の記録を優先し、無ければ最新の記録を表示する
        if (prev && !prev.clock_out && log.clock_out) continue;
        logMap[log.staff_id] = { clock_in: log.clock_in, clock_out: log.clock_out, break_start: log.break_start, break_end: log.break_end };
      }
      for (const log of openLogs || []) {
        if (!log.clock_in || (logMap[log.staff_id] && !logMap[log.staff_id].clock_out)) continue;
        logMap[log.staff_id] = { clock_in: log.clock_in, clock_out: null, break_start: log.break_start, break_end: log.break_end };
      }
      setStaffTodayLogs(logMap);
    } catch {
      toast.error('スタッフ情報の読み込みに失敗しました');
    }
  };

  useEffect(() => {
    loadStaffAndLogs();
  }, [storeId, isHq]);

  useEffect(() => {
    setFaceEnabled(null);
    let cancelled = false;
    if (!storeId) {
      if (!isHq) { setFaceEnabled(false); return; }
      callFaceAuth<{ station: boolean }>({ action: "policy" })
        .then((r) => { if (!cancelled) setFaceEnabled(!!r.station); })
        .catch(() => { if (!cancelled) setFaceEnabled(false); });
      return () => { cancelled = true; };
    }
    supabase.from("stores").select("face_auth_enabled").eq("id", storeId).maybeSingle()
      .then(({ data }) => { if (!cancelled) setFaceEnabled(!!(data as any)?.face_auth_enabled); });
    return () => { cancelled = true; };
  }, [storeId, isHq]);

  // 選んだ従業員の所属の顔認証の設定を、サーバーで確認する(この端末の設定がOFFのときだけ。ONなら、確認は要らない)。
  // 確認できないときは、これまでどおり顔認証なしで進める(打刻を止めない)
  useEffect(() => {
    if (!selectedStaff || faceEnabled !== false) return;
    const sid = selectedStaff.id;
    let cancelled = false;
    callFaceAuth<{ home: boolean }>({ action: "policy", staff_id: sid })
      .then((r) => { if (!cancelled) setHomeFace({ staffId: sid, on: !!r.home }); })
      .catch(() => { if (!cancelled) setHomeFace({ staffId: sid, on: false }); });
    return () => { cancelled = true; };
  }, [selectedStaff?.id, selectSeq, faceEnabled]);

  // 顔データのある従業員を確認する(顔データそのものは端末に来ない。登録済みかどうかだけ分かる)
  useEffect(() => {
    if (!faceEnabled || staffList.length === 0) return;
    const ids = staffList.map((s) => s.id);
    callFaceAuth<{ registered: string[] }>({ action: "status", staff_ids: ids })
      .then((r) => setFaceRegistered((prev) => {
        const next = new Set(prev);
        ids.forEach((i) => next.delete(i));
        r.registered.forEach((i) => next.add(i));
        return next;
      }))
      .catch(() => {});
  }, [faceEnabled, staffList]);

  // 長押し(250ms)してからドラッグ開始とする。スクロール操作と誤反応しないようにするため
  const dragSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  );

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = staffList.findIndex(s => s.id === active.id);
    const newIndex = staffList.findIndex(s => s.id === over.id);
    if (oldIndex === -1 || newIndex === -1) return;
    const reordered = arrayMove(staffList, oldIndex, newIndex);
    setStaffList(reordered);
    setSavingOrder(true);
    try {
      await Promise.all(
        reordered.map((s, idx) =>
          supabase.from("staff_members").update({ sort_order: idx + 1 }).eq("id", s.id)
        )
      );
    } catch {
      toast.error("並び順の保存に失敗しました");
    } finally {
      setSavingOrder(false);
    }
  };

  // トップ画面に戻す(選んだ従業員・顔認証の状態をすべて解除する)
  const resetToTop = () => {
    if (punchTimer.current) { clearTimeout(punchTimer.current); punchTimer.current = null; }
    setPunchLocked(false);
    selectedIdRef.current = null;
    setSelectedStaff(null);
    setTodayLog(null);
    setHelpBadge(null);
    setFaceStatus(null);
    setFaceScreen(null);
    setMealPrompt(null);
    setMealBusy(false);
  };

  // 顔認証ONの店舗: 登録済みなら「顔認証をする」、未登録なら「顔を登録する」を出す
  const checkFaceStatus = async (staff: StaffMember) => {
    // 結果が返ったときに、まだ同じ人を選んでいる場合だけ反映する
    const apply = (status: "need-verify" | "need-enroll" | "pending") => {
      if (selectedIdRef.current !== staff.id) return;
      setFaceStatus((prev) => (prev?.staffId === staff.id ? { staffId: staff.id, status } : prev));
    };
    setFaceStatus({ staffId: staff.id, status: "checking" });
    let registered = faceRegistered.has(staff.id);
    if (!registered) {
      // ヘルプで他店舗から来た従業員もあるため、登録状況をサーバーで確認してから決める
      try {
        const r = await callFaceAuth<{ registered: string[] }>({ action: "status", staff_ids: [staff.id] });
        registered = r.registered.includes(staff.id);
      } catch {
        // 確認できないときは、既存の顔データを上書きしないよう登録には進まず、承認待ちとして打刻を進める
        if (selectedIdRef.current !== staff.id) return;
        toast.info("顔認証を使えないため、店長の承認待ちとして打刻します");
        apply("pending");
        return;
      }
    }
    apply(registered ? "need-verify" : "need-enroll");
  };

  // 顔認証ONの店舗で、人を選んだら確認を始める(店舗の設定を読み込む前に選んだ場合も、読み込み後に始める)
  useEffect(() => {
    if (faceOn && selectedStaff && faceStatus?.staffId !== selectedStaff.id) checkFaceStatus(selectedStaff);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [faceOn, selectedStaff?.id, selectSeq]);

  const selectStaff = async (staff: StaffMember, helpStoreName?: string) => {
    // 前の人の打刻のあとの3秒のタイマーが、この人の画面を閉じないように取り消す
    if (punchTimer.current) { clearTimeout(punchTimer.current); punchTimer.current = null; }
    setPunchLocked(false);
    selectedIdRef.current = staff.id;
    setMealPrompt(null);
    setFaceScreen(null);
    setFaceStatus(null);   // 顔認証ONなら、上の useEffect が確認を始める
    setHomeFace(null);     // 所属の顔認証の設定も、選び直すたびに確認する
    setSelectSeq((n) => n + 1);
    setSelectedStaff(staff);
    setHelpBadge(helpStoreName ?? null);
    setShowStaffList(false);
    setShowHelpStoreList(false);
    setShowHelpStaffList(false);
    setLoading(true);
    setLoadFailed(false);
    setStaleOpen(null);
    setTodayLog(null);
    const today = toBusinessDateStr(new Date());
    const cols = "id, store_id, date, clock_in, clock_out, actual_cost, break_start, break_end, clock_in_recorded_at";
    // 今日の記録(ランチとディナーの2件がありうる)と、出勤中のままの記録(どの店舗・どの日でも)を読む
    const [todayRes, openRes] = await Promise.all([
      supabase.from("attendance_logs").select(cols).eq("staff_id", staff.id).eq("date", today).order("clock_in", { ascending: true }),
      supabase.from("attendance_logs").select(cols).eq("staff_id", staff.id).is("clock_out", null).not("clock_in", "is", null)
        .order("clock_in_recorded_at", { ascending: false, nullsFirst: false }).limit(5),
    ]);
    if (selectedIdRef.current !== staff.id) return;   // 読み込み中に別の人を選んだ
    if (todayRes.error || openRes.error) {
      setLoadFailed(true);
      setLoading(false);
      return;
    }
    const rows = (todayRes.data || []) as (AttendanceLog & { clock_in_recorded_at?: string | null })[];
    const opens = (openRes.data || []) as (AttendanceLog & { clock_in_recorded_at?: string | null })[];
    const since = Date.now() - OPEN_WINDOW_MS;
    const isRecent = (r: { clock_in_recorded_at?: string | null }) => !!r.clock_in_recorded_at && new Date(r.clock_in_recorded_at).getTime() > since;
    // 出勤中: 18時間以内の出勤(朝5時をまたいだ前の営業日の出勤や、ヘルプ先の店舗の出勤も含む)。サーバーの退勤と同じ基準
    const open = opens.find(isRecent);
    // それより前の出勤のまま退勤がない記録は、退勤漏れとして知らせる(今日の出勤は、今までどおりできる)
    const stale = opens.find((r) => !isRecent(r));
    if (stale?.date && stale.clock_in) setStaleOpen({ date: stale.date, clock_in: stale.clock_in });
    const inActiveStore = rows.filter((r) => (r.store_id ?? "") === (storeId ?? "") && r.clock_out);
    setTodayLog(open ?? inActiveStore[inActiveStore.length - 1] ?? null);
    setLoading(false);
  };

  // ヘルプ(応援)出勤:同じ企業内の他店舗一覧を表示する
  const openHelpStoreList = async () => {
    if (!user?.enterpriseId) return;
    setLoadingHelp(true);
    setShowHelpStoreList(true);
    try {
      let q = supabase.from("stores").select("id, name").eq("enterprise_id", user.enterpriseId).order("name");
      const selfId = storeId || user.storeId;
      if (selfId) q = q.neq("id", selfId);
      const { data } = await q;
      const list = (data || []) as HelpStore[];
      // 店舗の端末には「本部」も出す(本部の従業員がいるとき)。本部の端末には店舗だけ
      setHelpStores(!isHq && hasHqStaff ? [{ id: HQ_HELP_ID, name: "本部" }, ...list] : list);
    } catch {
      toast.error("店舗一覧の読み込みに失敗しました");
    } finally {
      setLoadingHelp(false);
    }
  };

  // ヘルプ(応援)出勤:選択した店舗の従業員一覧を表示する
  const openHelpStaffList = async (store: HelpStore) => {
    setSelectedHelpStore(store);
    setLoadingHelp(true);
    setShowHelpStoreList(false);
    setShowHelpStaffList(true);
    try {
      let memberQ: any = supabase
        .from("staff_members")
        .select("id, name, role, hourly_rate, wage_type, daily_rate, sort_order, store_id");
      memberQ = store.id === HQ_HELP_ID ? memberQ.is("store_id", null).eq("enterprise_id", user!.enterpriseId) : memberQ.eq("store_id", store.id);
      const { data: members, error } = await memberQ.eq("status", "active")
        .not("role", "in", '("admin","owner","kiosk")')
        .order("sort_order", { ascending: true, nullsFirst: false })
        .order("name");
      if (error) console.error("openHelpStaffList error:", error);
      setHelpStaffList((members || []) as StaffMember[]);
    } catch (e) {
      console.error("openHelpStaffList exception:", e);
      toast.error("スタッフ情報の読み込みに失敗しました");
    } finally {
      setLoadingHelp(false);
    }
  };

  // 打刻時刻は端末側の時計ではなく、record_punch() RPC内のサーバーnow()を正とする
  // （端末の時計を変更した打刻の偽装を防ぐため。restro-radar-plus側の自己打刻画面と共通の仕組み）
  // 顔を確認できなかった打刻に印を付け、店長・オーナー・管理者へ承認を依頼する(通知はサーバーが送る)
  const flagFacePending = async (logId: string) => {
    if (!facePending) return;
    for (let i = 0; i < 2; i++) {
      try {
        await callFaceAuth({ action: "pending", log_id: logId });
        toast.info("顔を確認できなかったため、店長に承認をお願いしました");
        return;
      } catch { /* もう1回試す */ }
    }
    toast.error("店長への承認依頼を送れませんでした。店長に直接お知らせください");
  };

  // 打刻中(サーバーの返事待ち)。押した瞬間に止めて、2回押しで出勤が2件できないようにする
  const submittingRef = useRef(false);
  const punch = async (action: "in" | "out" | "break_start" | "break_end") => {
    if (!canPunch || submittingRef.current) return;   // 顔認証ONの店舗では、顔認証のあとに打刻する
    submittingRef.current = true;
    setPunchLocked(true);
    try {
      // まかない有無の確認が必要な打刻は、先に「あり/なし」を聞く。選ぶまで、打刻しない(打刻は、選んだあとに記録する)
      if (action !== "break_end") {
        const willPunch = action === "in" || (action === "out" && !!todayLog) || (action === "break_start" && !!todayLog && !todayLog.break_start);
        if (willPunch && (await needsMeal(action))) {
          setMealPrompt({ action });
          return;   // 打刻はまだしない。ボタンは、選ぶまで押せないまま(画面は「あり/なし」に切り替わる)
        }
      }
      const ok = await doPunch(action);
      if (!ok) setPunchLocked(false);   // 失敗・何もしなかったときは、もう一度押せるように戻す
    } finally {
      submittingRef.current = false;
    }
  };

  // その人の所属店舗の設定が、いまの打刻(出勤/休憩開始/退勤)で聞く設定なら true。設定が読めないときは、聞かない(打刻を止めない)
  const MEAL_TIMING_ACTION: Record<string, string> = { clock_in: "in", break_start: "break_start", clock_out: "out" };
  const needsMeal = async (action: "in" | "break_start" | "out"): Promise<boolean> => {
    // 所属店舗の設定で決める(ヘルプ先の設定ではない)。所属が本部(店舗なし)の人は、確認しない。所属が分からない一覧のときだけ、従来どおり打刻する店舗の設定
    const home = selectedStaff ? selectedStaff.store_id : undefined;
    const sid = (home !== undefined ? home : (action === "in" ? storeId : (todayLog?.store_id ?? storeId))) || null;
    if (!sid) return false;
    try {
      const { data, error } = await supabase.from("stores").select("meal_check_timing").eq("id", sid).maybeSingle();
      if (error) return false;
      const timing = String((data as any)?.meal_check_timing ?? "none");
      return MEAL_TIMING_ACTION[timing] === action;
    } catch {
      return false;
    }
  };

  // 打刻の直後に、選んだ「あり/なし」を記録する(打刻は記録済み。ここだけ失敗したときは、「未回答」として店長に確認が出る)
  const saveMeal = async (row: AttendanceLog, taken: boolean | undefined) => {
    if (taken === undefined) return;
    const { error } = await (supabase as any).rpc("record_meal", { p_log_id: row.id, p_taken: taken });
    if (error) { toast.error(`まかないの記録に失敗しました。店長に伝えてください: ${error.message ?? ""}`); return; }
    toast.success(`まかない: ${taken ? "あり" : "なし"}`);
  };

  // 「あり/なし」を選んだら、そのあとで、打刻を記録する。打刻に失敗したときは、画面はそのまま(もう一度選べる)
  const answerMeal = async (taken: boolean) => {
    if (!mealPrompt || mealBusy || submittingRef.current) return;
    submittingRef.current = true;
    setMealBusy(true);
    try {
      const ok = await doPunch(mealPrompt.action, taken);
      if (ok) setMealPrompt(null);   // 打刻できた。「打刻しました」の表示から、3秒でトップに戻る
    } finally {
      setMealBusy(false);
      submittingRef.current = false;
    }
  };

  // 答えないまま30秒たったら、打刻しないで、トップ画面に戻す(「あり/なし」を選ぶまで、打刻は記録されない)
  useEffect(() => {
    if (!mealPrompt) return;
    const id = setTimeout(() => { resetToTop(); loadStaffAndLogs(); }, 30_000);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mealPrompt]);

  // mealAnswer: まかない有無を先に聞いた打刻のときだけ、選んだ「あり/なし」(打刻の直後に記録する)
  const doPunch = async (action: "in" | "out" | "break_start" | "break_end", mealAnswer?: boolean): Promise<boolean> => {
    if (!selectedStaff || !user || (!storeId && !isHq)) return false;

    if (action === "in") {
      const { data, error } = await supabase.rpc("record_punch", {
        p_staff_id: selectedStaff.id,
        p_staff_name: selectedStaff.name,
        p_store_id: storeId || null,
        p_hourly_rate: selectedStaff.hourly_rate,
        p_action: "in",
      });

      if (error || !data) { console.error("出勤打刻 error:", error); toast.error(`出勤打刻に失敗しました: ${error?.message ?? ""}`); return false; }
      const row = data as unknown as AttendanceLog;
      toast.success(`${selectedStaff.name}さん ${row.clock_in} 出勤しました`);
      await flagFacePending(row.id);
      setTodayLog(row);
      setPunchLocked(true);
      await saveMeal(row, mealAnswer);
      punchTimer.current = setTimeout(() => {
        punchTimer.current = null;
        resetToTop();
        loadStaffAndLogs();
      }, 3000);
      return true;

    } else if (action === "break_start") {
      if (!todayLog) return false;
      // 既に休憩記録がある場合は上書きしない（2回目以降の休憩は記録しない旨を通知）
      if (todayLog.break_start) {
        toast.info("本日の休憩は既に記録済みです");
        return false;
      }
      const { data, error } = await supabase.rpc("record_punch", {
        p_staff_id: selectedStaff.id,
        p_staff_name: selectedStaff.name,
        p_store_id: (todayLog.store_id ?? storeId) || null,
        p_hourly_rate: selectedStaff.hourly_rate,
        p_action: "break_start",
      });

      if (error || !data) { toast.error(`休憩打刻に失敗しました: ${error?.message ?? ""}`); return false; }
      const row = data as unknown as AttendanceLog;
      toast.success(`${selectedStaff.name}さん ${row.break_start} 休憩開始`);
      await flagFacePending(row.id);
      setTodayLog(row);
      setPunchLocked(true);
      await saveMeal(row, mealAnswer);
      punchTimer.current = setTimeout(() => {
        punchTimer.current = null;
        resetToTop();
        loadStaffAndLogs();
      }, 3000);
      return true;

    } else if (action === "break_end") {
      if (!todayLog) return false;
      const { data, error } = await supabase.rpc("record_punch", {
        p_staff_id: selectedStaff.id,
        p_staff_name: selectedStaff.name,
        p_store_id: (todayLog.store_id ?? storeId) || null,
        p_hourly_rate: selectedStaff.hourly_rate,
        p_action: "break_end",
      });

      if (error || !data) { toast.error(`休憩終了打刻に失敗しました: ${error?.message ?? ""}`); return false; }
      const row = data as unknown as AttendanceLog;
      toast.success(`${selectedStaff.name}さん ${row.break_end} 休憩終了`);
      await flagFacePending(row.id);
      setTodayLog(row);
      setPunchLocked(true);
      punchTimer.current = setTimeout(() => {
        punchTimer.current = null;
        resetToTop();
        loadStaffAndLogs();
      }, 3000);
      return true;

    } else {
      if (!todayLog) return false;
      const { data, error } = await supabase.rpc("record_punch", {
        p_staff_id: selectedStaff.id,
        p_staff_name: selectedStaff.name,
        p_store_id: (todayLog.store_id ?? storeId) || null,
        p_hourly_rate: selectedStaff.hourly_rate,
        p_action: "out",
      });

      if (error || !data) { console.error("退勤打刻 error:", error); toast.error(`退勤打刻に失敗しました: ${error?.message ?? ""}`); return false; }
      const row = data as unknown as AttendanceLog;
      if (row.clock_in && row.clock_out && row.date) {
        const sunday = sundayOfWeek(row.date);
        const { data: weekRows } = await supabase.from("attendance_logs")
          .select("date, clock_in, clock_out, break_start, break_end, is_legal_holiday")
          .eq("staff_id", selectedStaff.id)
          .gte("date", sunday).lt("date", row.date);
        const priorWeeklyMins = (weekRows ?? [])
          .filter((r: any) => !r.is_legal_holiday && r.clock_in && r.clock_out)
          .reduce((sum: number, r: any) => sum + dailyNormalMinutes(r.clock_in, r.clock_out, r.break_start, r.break_end), 0);
        const cost = calcCost(row.clock_in, row.clock_out, selectedStaff.hourly_rate, row.break_start, row.break_end, priorWeeklyMins, selectedStaff.wage_type, selectedStaff.daily_rate);
        // ヘルプ先のキオスクからの退勤でも書けるように、サーバーの関数で書き込む
        const { error: costErr } = await supabase.rpc("set_attendance_cost", { p_log_id: row.id, p_cost: cost });
        if (costErr) console.error("set_attendance_cost error:", costErr);
      }
      toast.success(`${selectedStaff.name}さん ${row.clock_out} 退勤しました`);
      await flagFacePending(row.id);
      setTodayLog(row);
      setPunchLocked(true);
      await saveMeal(row, mealAnswer);
      punchTimer.current = setTimeout(() => {
        punchTimer.current = null;
        resetToTop();
        loadStaffAndLogs();
      }, 3000);
      return true;
    }
    return false;
  };

  const time = now.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const date = now.toLocaleDateString("ja-JP", { month: "long", day: "numeric", weekday: "short" });

  const isOnBreak = todayLog?.clock_in && todayLog?.break_start && !todayLog?.break_end && !todayLog?.clock_out;
  const isWorking = todayLog?.clock_in && !todayLog?.clock_out && !isOnBreak;
  const isDone = todayLog?.clock_in && todayLog?.clock_out;

  // 顔認証のあと、打刻せずに放置されたら、30秒でトップ画面に戻す
  useEffect(() => {
    if (!selectedStaff || faceScreen || (currentFace !== "ok" && currentFace !== "pending")) return;
    const id = setTimeout(resetToTop, 30_000);
    return () => clearTimeout(id);
  }, [selectedStaff, currentFace, faceScreen]);

  // 打刻の画面の上に出す、顔認証の欄(顔認証ONの店舗だけ)
  const facePanel = selectedStaff && !loading && faceUnknown ? (
    <div className="text-center py-4 text-muted-foreground text-sm">店舗の設定を確認しています…</div>
  ) : selectedStaff && !loading && currentFace ? (
    currentFace === "ok" ? (
      <div className="bg-green-50 border border-green-300 rounded-2xl p-4 text-center">
        <p className="text-lg font-bold text-green-700">✅ 顔認証OK</p>
        <p className="text-xs text-muted-foreground mt-1">下のボタンから打刻してください</p>
      </div>
    ) : currentFace === "pending" ? (
      <div className="bg-orange-50 border border-orange-300 rounded-2xl p-4 text-center">
        <p className="text-sm font-bold text-orange-800">顔を確認できませんでした</p>
        <p className="text-xs text-orange-700 mt-1">このまま打刻できます。店長があとで確認します。</p>
      </div>
    ) : currentFace === "checking" ? (
      <div className="text-center py-4 text-muted-foreground text-sm">顔認証の準備をしています…</div>
    ) : (
      <div className="space-y-2">
        <button
          onClick={() => setFaceScreen(currentFace === "need-enroll" ? "enroll" : "verify")}
          className="w-full bg-gradient-primary text-primary-foreground rounded-2xl py-6 font-bold text-lg flex items-center justify-center gap-3 active:scale-[0.98] transition shadow-lg ring-4 ring-orange-200"
        >
          <ScanFace size={26} />
          {currentFace === "need-enroll" ? "顔を登録する" : "顔認証をする"}
        </button>
        <p className="text-center text-xs text-muted-foreground">
          {currentFace === "need-enroll" ? "初回だけ、顔の登録が必要です。登録のあとに打刻できます" : "顔認証のあとに、打刻できます"}
        </p>
      </div>
    )
  ) : null;

  if (faceScreen && selectedStaff) {
    const staff = selectedStaff;
    const backToPunch = () => setFaceScreen(null);
    return faceScreen === "verify" ? (
      <FaceVerifyScreen
        staffName={staff.name} staffId={staff.id}
        onSuccess={() => { setFaceStatus({ staffId: staff.id, status: "ok" }); setFaceScreen(null); }}
        onPending={() => { setFaceStatus({ staffId: staff.id, status: "pending" }); setFaceScreen(null); }}
        onCancel={backToPunch} onTimeout={resetToTop}
      />
    ) : (
      <FaceEnrollScreen
        staffName={staff.name} staffId={staff.id}
        onDone={() => {
          setFaceRegistered((prev) => new Set(prev).add(staff.id));
          setFaceStatus({ staffId: staff.id, status: "ok" });
          setFaceScreen(null);
        }}
        onCancel={backToPunch} onTimeout={resetToTop}
      />
    );
  }

  if (showHelpStoreList) {
    return (
      <div className="min-h-screen bg-background">
        <div className="max-w-md mx-auto px-6 py-8">
          <div className="flex items-center gap-3 mb-6">
            <button
              onClick={() => setShowHelpStoreList(false)}
              className="p-2 rounded-xl bg-secondary"
            >
              <ChevronLeft size={20} />
            </button>
            <h1 className="text-xl font-bold flex-1">{isHq ? "ヘルプ：店舗を選択" : "ヘルプ：店舗・本部を選択"}</h1>
          </div>
          {loadingHelp ? (
            <div className="text-center py-12 text-muted-foreground">読み込み中...</div>
          ) : (
            <div className="space-y-3">
              {helpStores.map(store => (
                <button
                  key={store.id}
                  onClick={() => openHelpStaffList(store)}
                  className="w-full bg-white border border-border rounded-2xl p-5 text-left flex items-center justify-between active:scale-[0.98] transition shadow-sm"
                >
                  <div className="flex items-center gap-3">
                    <Building2 size={20} className="text-orange-500" />
                    <p className="text-lg font-bold text-foreground">{store.name}</p>
                  </div>
                  <ChevronLeft size={20} className="rotate-180 text-muted-foreground" />
                </button>
              ))}
              {helpStores.length === 0 && (
                <p className="text-center text-muted-foreground py-12">ヘルプ可能な他店舗がありません</p>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (showHelpStaffList) {
    return (
      <div className="min-h-screen bg-background">
        <div className="max-w-md mx-auto px-6 py-8">
          <div className="flex items-center gap-3 mb-6">
            <button
              onClick={() => { setShowHelpStaffList(false); setShowHelpStoreList(true); }}
              className="p-2 rounded-xl bg-secondary"
            >
              <ChevronLeft size={20} />
            </button>
            <h1 className="text-xl font-bold flex-1">ヘルプ：{selectedHelpStore?.name}</h1>
          </div>
          {loadingHelp ? (
            <div className="text-center py-12 text-muted-foreground">読み込み中...</div>
          ) : (
            <div className="space-y-3">
              {helpStaffList.map(staff => (
                <button
                  key={staff.id}
                  onClick={() => selectStaff(staff, selectedHelpStore?.name)}
                  className="w-full bg-white border border-border rounded-2xl p-5 text-left flex items-center justify-between active:scale-[0.98] transition shadow-sm"
                >
                  <p className="text-lg font-bold text-foreground">{staff.name}</p>
                  <ChevronLeft size={20} className="rotate-180 text-muted-foreground" />
                </button>
              ))}
              {helpStaffList.length === 0 && (
                <p className="text-center text-muted-foreground py-12">従業員が登録されていません</p>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (showStaffList) {
    return (
      <div className="min-h-screen bg-background">
        <div className="max-w-md mx-auto px-6 py-8">
          <div className="flex items-center gap-3 mb-2">
            <button
              onClick={() => (reorderMode ? setReorderMode(false) : setShowStaffList(false))}
              className="p-2 rounded-xl bg-secondary"
            >
              <ChevronLeft size={20} />
            </button>
            <h1 className="text-xl font-bold flex-1">{reorderMode ? "並び替え" : "従業員を選択"}</h1>
            {reorderMode ? (
              <button
                onClick={() => setReorderMode(false)}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-gradient-primary text-primary-foreground text-sm font-bold"
              >
                <Check size={16} /> 完了
              </button>
            ) : (
              <button
                onClick={() => setReorderMode(true)}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-secondary text-sm font-medium"
              >
                <ArrowUpDown size={16} /> 並び替え
              </button>
            )}
          </div>
          {reorderMode && (
            <p className="text-xs text-muted-foreground mb-6">
              {savingOrder ? "保存中..." : "カードを長押しすると並び替えられます"}
            </p>
          )}
          {!reorderMode && <div className="mb-6" />}

          {reorderMode ? (
            <DndContext sensors={dragSensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
              <SortableContext items={staffList.map(s => s.id)} strategy={verticalListSortingStrategy}>
                <div className="space-y-3">
                  {staffList.map(staff => (
                    <SortableStaffCard key={staff.id} staff={staff} />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
          ) : (
            <div className="space-y-3">
              {staffList.map(staff => (
                <button
                  key={staff.id}
                  onClick={() => selectStaff(staff)}
                  className="w-full bg-white border border-border rounded-2xl p-5 text-left flex items-center justify-between active:scale-[0.98] transition shadow-sm"
                >
                  <div>
                    <p className="text-lg font-bold text-foreground">{staff.name}</p>
                    {staffTodayLogs[staff.id] && (() => {
                      const l = staffTodayLogs[staff.id];
                      const isBreaking = l.break_start && !l.break_end && !l.clock_out;
                      const color = l.clock_out ? '#9ca3af' : isBreaking ? '#f97316' : '#16a34a';
                      const label = l.clock_out
                        ? `退勤済 ${l.clock_in} → ${l.clock_out}`
                        : isBreaking
                          ? `休憩中 ${l.break_start}〜`
                          : `出勤中 ${l.clock_in}〜`;
                      return <p className="text-xs mt-0.5 font-medium" style={{ color }}>{label}</p>;
                    })()}
                  </div>
                  <ChevronLeft size={20} className="rotate-180 text-muted-foreground" />
                </button>
              ))}
              {staffList.length === 0 && (
                <p className="text-center text-muted-foreground py-12">従業員が登録されていません</p>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <div className="max-w-md mx-auto w-full px-6 pt-8 pb-2 flex items-center justify-between">
        <div>
          <p className="text-xs text-muted-foreground">{activeStoreName}</p>
          <h1 className="text-base font-bold text-foreground">ピタッと勤怠</h1>
        </div>
        <button
          onClick={logout}
          className="text-xs text-muted-foreground px-3 py-1.5 rounded-lg bg-secondary"
        >
          ログアウト
        </button>
      </div>

      {switchedToPair && (
        <div className="max-w-md mx-auto w-full px-6 mt-2">
          <div className="flex items-center justify-between gap-3 rounded-2xl bg-orange-100 border border-orange-300 px-4 py-3">
            <p className="text-sm font-bold text-orange-800">「{activeStoreName}」として打刻中</p>
            {!selectedStaff && (
              <button
                onClick={() => setActiveStoreId(null)}
                className="text-xs font-bold text-orange-700 px-3 py-1.5 rounded-lg bg-white border border-orange-300"
              >
                元に戻す
              </button>
            )}
          </div>
        </div>
      )}

      <div className="max-w-md mx-auto w-full px-6 mt-4">
        <section className="rounded-3xl bg-gradient-primary text-primary-foreground p-8 text-center shadow-lg">
          <p className="text-sm opacity-90">{date}</p>
          <p className="text-6xl font-bold tracking-tight tabular-nums mt-2">{time}</p>
          {selectedStaff && (
            <div className="mt-4 px-4 py-2 rounded-full bg-white/20 text-base font-bold inline-block">
              {selectedStaff.name}さん
              {helpBadge && <span className="ml-1.5 text-sm font-medium opacity-90">(ヘルプ:{helpBadge}より)</span>}
            </div>
          )}
        </section>
      </div>

      <div className="max-w-md mx-auto w-full px-6 mt-6 space-y-3 flex-1">
        {!mealPrompt && facePanel}
        {selectedStaff && !loading && staleOpen && (
          <div className="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            <p className="font-bold">前回の退勤が記録されていません</p>
            <p className="text-xs mt-1">{staleOpen.date.slice(5).replace("-", "/")} {staleOpen.clock_in} の出勤のあと、退勤が記録されていません。店長に伝えてください（店長はシフトボードから退勤の時刻を入力できます）。</p>
          </div>
        )}
        {!selectedStaff ? (
          <>
            <p className="text-center text-muted-foreground text-sm mb-2">
              従業員を選択して出退勤してください
            </p>
            <button
              onClick={() => setShowStaffList(true)}
              className="w-full bg-gradient-primary text-primary-foreground rounded-2xl py-6 font-bold text-lg flex items-center justify-center gap-3 active:scale-[0.98] transition shadow-lg disabled:opacity-35 disabled:shadow-none"
            >
              <Users size={24} />
              従業員を選択する
            </button>
            {hasHelpStores && (
              <button
                onClick={openHelpStoreList}
                className="w-full bg-white border-2 border-orange-300 text-orange-600 rounded-2xl py-5 font-bold text-base flex items-center justify-center gap-3 active:scale-[0.98] transition"
              >
                <HeartHandshake size={22} />
                {isHq ? "ヘルプ（店舗から応援）" : "ヘルプ（他店舗・本部から応援）"}
              </button>
            )}
            {pairStore && !switchedToPair && (
              <button
                onClick={() => setActiveStoreId(pairStore.id)}
                className="w-full text-center text-xs text-muted-foreground underline underline-offset-2 py-2"
              >
                打刻する店舗を切り替える（{pairStore.name}）
              </button>
            )}
          </>
        ) : mealPrompt ? (
          <div className="text-center" role="group" aria-label="まかない有無">
            <p className="text-lg font-bold text-foreground">まかない有無</p>
            <p className="text-xs text-muted-foreground mt-1 mb-3">
              選ぶと、{mealPrompt.action === "out" ? "退勤" : mealPrompt.action === "in" ? "出勤" : "休憩開始"}が完了します
            </p>
            <div className="grid grid-cols-2 gap-3">
              <button
                onClick={() => answerMeal(true)} disabled={mealBusy}
                className="bg-gradient-primary text-primary-foreground rounded-2xl py-5 font-bold text-xl active:scale-[0.98] transition shadow-lg disabled:opacity-35 disabled:shadow-none"
              >
                あり
              </button>
              <button
                onClick={() => answerMeal(false)} disabled={mealBusy}
                className="bg-white border-2 border-border text-foreground rounded-2xl py-5 font-bold text-xl active:scale-[0.98] transition disabled:opacity-35"
              >
                なし
              </button>
            </div>
          </div>
        ) : loading ? (
          <div className="text-center py-8 text-muted-foreground">読み込み中...</div>
        ) : loadFailed ? (
          <div className="text-center py-6 space-y-3">
            <p className="text-sm text-destructive font-bold">打刻の状態を読み込めませんでした</p>
            <p className="text-xs text-muted-foreground">通信の状態を確かめて、もう一度読み込んでください。</p>
            <button onClick={() => selectStaff(selectedStaff, helpBadge ?? undefined)}
              className="w-full bg-gradient-primary text-primary-foreground rounded-2xl py-4 font-bold">もう一度読み込む</button>
          </div>
        ) : isDone ? (
          <div className="text-center">
            <div className="bg-muted rounded-2xl py-8 px-4 mb-4">
              <p className="text-base font-medium text-muted-foreground">本日の勤務が終了しました</p>
              <p className="text-sm text-muted-foreground mt-1">
                {todayLog?.clock_in} → {todayLog?.clock_out}
              </p>
            </div>
            <p className="text-xs text-muted-foreground mb-4">
              ランチのあとにディナーも勤務する場合など、続けて勤務する場合は、下のボタンからもう一度出勤を記録できます。
            </p>
            <div className="space-y-3">
              <button
                onClick={() => {
                  if (window.confirm("もう一度、出勤を記録します（ランチのあとのディナー勤務など）。よろしいですか？")) punch("in");
                }}
                disabled={!canPunch}
                className="w-full bg-gradient-primary text-primary-foreground rounded-2xl py-6 font-bold text-lg flex items-center justify-center gap-3 active:scale-[0.98] transition shadow-lg disabled:opacity-35 disabled:shadow-none"
              >
                <LogIn size={24} />
                もう一度出勤する
              </button>
              <button
                onClick={resetToTop}
                className="w-full bg-secondary text-foreground rounded-2xl py-4 font-medium text-sm"
              >
                戻る
              </button>
            </div>
          </div>
        ) : isOnBreak ? (
          <>
            <div className="bg-orange-50 border border-orange-200 rounded-2xl p-4 text-center">
              <p className="text-sm text-orange-700 font-medium">休憩中</p>
              <p className="text-xs text-muted-foreground mt-1">休憩開始: {todayLog?.break_start}</p>
            </div>
            <button
              onClick={() => punch("break_end")}
              disabled={!canPunch}
              className="w-full bg-gradient-primary text-primary-foreground rounded-2xl py-6 font-bold text-lg flex items-center justify-center gap-3 active:scale-[0.98] transition shadow-lg disabled:opacity-35 disabled:shadow-none"
            >
              <Coffee size={24} />
              休憩終了
            </button>
            <button
              onClick={resetToTop}
              className="w-full bg-secondary text-foreground rounded-2xl py-4 font-medium text-sm"
            >
              戻る
            </button>
          </>
        ) : isWorking ? (
          <>
            <div className="bg-green-50 border border-green-200 rounded-2xl p-4 text-center">
              <p className="text-sm text-green-700 font-medium">出勤中</p>
              <p className="text-xs text-muted-foreground mt-1">出勤時刻: {todayLog?.clock_in}</p>
            </div>
            <button
              onClick={() => punch("out")}
              disabled={!canPunch}
              className="w-full bg-gradient-primary text-primary-foreground rounded-2xl py-6 font-bold text-lg flex items-center justify-center gap-3 active:scale-[0.98] transition shadow-lg disabled:opacity-35 disabled:shadow-none"
            >
              <LogOut size={24} />
              退勤する
            </button>
            <button
              onClick={() => punch("break_start")}
              disabled={!canPunch}
              className="w-full bg-orange-400 text-white rounded-2xl py-6 font-bold text-lg flex items-center justify-center gap-3 active:scale-[0.98] transition shadow-lg disabled:opacity-35 disabled:shadow-none"
            >
              <Coffee size={24} />
              休憩開始
            </button>
            <button
              onClick={resetToTop}
              className="w-full bg-secondary text-foreground rounded-2xl py-4 font-medium text-sm"
            >
              戻る
            </button>
          </>
        ) : (
          <>
            <button
              onClick={() => punch("in")}
              disabled={!canPunch}
              className="w-full bg-gradient-primary text-primary-foreground rounded-2xl py-6 font-bold text-lg flex items-center justify-center gap-3 active:scale-[0.98] transition shadow-lg disabled:opacity-35 disabled:shadow-none"
            >
              <LogIn size={24} />
              出勤する
            </button>
            <button
              onClick={resetToTop}
              className="w-full bg-secondary text-foreground rounded-2xl py-4 font-medium text-sm"
            >
              戻る
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function SortableStaffCard({ staff }: { staff: StaffMember }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: staff.id });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
  };
  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      className="w-full bg-white border border-border rounded-2xl p-5 flex items-center justify-between shadow-sm touch-none select-none"
    >
      <p className="text-lg font-bold text-foreground">{staff.name}</p>
      <GripVertical size={20} className="text-muted-foreground flex-shrink-0" />
    </div>
  );
}