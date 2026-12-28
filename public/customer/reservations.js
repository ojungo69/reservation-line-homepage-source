// LIFF client bundle for /customer/reservations (view-only).
//
// Flow: liff.init -> fetch /api/public/my-reservations (header tokens) ->
// render list. The change-request feature (cancel/reschedule requests) was
// retired on 2026-08-01 — changes and cancellations go through the store's
// official LINE talk (the customer-facing guidance stopped naming phone on
// 2026-08-31), so this page only displays upcoming reservations.

const LIFF_SCRIPT_GLOBAL = "liff";
const STATUS_LABEL = {
  pending_approval: "承認待ち",
  confirmed: "確定"
};

const FAILURE_LABEL = {
  origin_blocked: "アクセス元を確認できません",
  rate_limited: "アクセスが集中しています。少し待ってから、もう一度お試しください",
  // 本人確認まわりの文言は public/app.js の lineGateReasonMessage と揃える
  // （2画面で同じ失敗が別の言い回しにならないように。変更時は両方を更新）。
  line_id_token_failed: "本人確認の有効期限が切れました。LINEでこのページを開き直してください",
  line_user_mismatch: "LINEログイン情報が一致しません。LINEでこのページを開き直してください",
  line_friendship_failed: "公式アカウントの友だち情報を確認できませんでした。時間をおいてもう一度お試しください",
  line_not_friend: "公式アカウントの友だち追加が必要です",
  line_permission_declined:
    "LINEの許可がまだありません。もう一度ボタンを押して、LINEの画面で許可を選んでください。解決しない場合は、公式LINEのトークからお問い合わせください",
  customer_blocked: "ご利用を停止されています",
  customer_lookup_failed: "顧客情報を取得できません。時間をおいてもう一度お試しください",
  line_identity_not_found: "予約済みの本人確認が必要です",
  missing_tokens: "LINEでこのページを開き直してください",
  missing_database: "システムエラーが発生しました。時間をおいてもう一度お試しください",
  // ブロック済み顧客の偽装 (invalid_request へのカムフラージュ) は予約フォーム側と共通
  // なので、入力修正で必ず解決するとは約束しない文言にする (app.js と同文)。
  invalid_request:
    "お手続きを受け付けできませんでした。入力内容をご確認のうえ、もう一度お試しください。解決しない場合は、お手数ですが店舗まで直接お問い合わせください",
  missing_liff_id: "ページを開けませんでした。お手数ですが、LINEのトーク画面から開き直してください。解決しない場合は店舗までお問い合わせください",
  liff_sdk_unavailable: "LINEミニアプリの読み込みに失敗しました。アプリを再起動してください"
};

// Named statusBanner (not `status`) so it never shadows the deprecated global
// `window.status`, which static analysis flags as a deprecated-API use.
const statusBanner = document.getElementById("status-banner");
const list = document.getElementById("reservations");
const retryButton = document.createElement("button");
retryButton.type = "button";
retryButton.className = "back-button";
retryButton.textContent = "再試行";
retryButton.setAttribute("aria-label", "予約の確認を再試行");
retryButton.hidden = true;
statusBanner?.after(retryButton);

const setStatus = (text, tone) => {
  if (!statusBanner) return;
  statusBanner.textContent = text ?? "";
  if (tone) {
    statusBanner.dataset.tone = tone;
  } else {
    delete statusBanner.dataset.tone;
  }
};

const showError = (reason) => {
  const label = FAILURE_LABEL[reason] ?? "通信に失敗しました";
  list?.removeAttribute("aria-busy");
  list?.replaceChildren();
  setStatus(label, "error");
  retryButton.hidden = false;
};

const waitForLiff = () =>
  new Promise((resolve, reject) => {
    if (globalThis[LIFF_SCRIPT_GLOBAL]) {
      resolve(globalThis[LIFF_SCRIPT_GLOBAL]);
      return;
    }
    let attempts = 0;
    const id = setInterval(() => {
      attempts += 1;
      if (globalThis[LIFF_SCRIPT_GLOBAL]) {
        clearInterval(id);
        resolve(globalThis[LIFF_SCRIPT_GLOBAL]);
      } else if (attempts > 100) {
        clearInterval(id);
        reject(new Error("liff_sdk_unavailable"));
      }
    }, 100);
  });

const readProfilePermission = async (liff) => {
  try {
    // LINE answers this over the network, and the SDK sets no limit.
    const limit = new Promise((resolve) => { globalThis.setTimeout(resolve, MY_RESERVATIONS_TIMEOUT_MS, { state: "unknown" }); });
    return (await Promise.race([liff.permission.query("profile"), limit])).state;
  } catch {
    return "unknown";
  }
};

// While LINE's screen is open, the customer can start another run. Only the newest one writes to the page, but any of them may show the list, and then the others stop.
let newestRun = 0;
let listsShown = 0;

// Same flow as ensureProfilePermission in public/app.js; keep both in step.
const ensureProfilePermission = async (liff, { isNewest, isOvertaken }) => {
  const permission = await readProfilePermission(liff);
  if (isOvertaken()) return false;
  if (permission !== "prompt" || typeof liff.permission.requestAll !== "function") return true;
  // Shown, with a working button, before LINE's screen opens: LINE does not say that requestAll() settles when the customer closes it.
  list?.removeAttribute("aria-busy");
  setStatus("LINEの画面で許可を選んでください。画面を閉じたときは、ボタンを押すともう一度開きます");
  retryButton.hidden = false;
  retryButton.disabled = false;
  let nothingToAsk = false;
  try {
    await liff.permission.requestAll();
  } catch (error) {
    // The first message means that LINE has no such screen here (before the review).
    nothingToAsk = /SkipChannelVerificationScreen is unavailable|already been approved/.test(error?.message);
  }
  if (isOvertaken()) return false;
  if (isNewest()) {
    // LINE's screen has ended: loading again, as bootstrap() began it.
    retryButton.disabled = true;
    list?.setAttribute("aria-busy", "true");
    setStatus("読み込み中…");
  }
  if (!nothingToAsk && (await readProfilePermission(liff)) === "prompt") throw new Error("line_permission_declined");
  return true;
};

const initLiff = async (run) => {
  const meta = document.querySelector('meta[name="line-liff-id"]');
  const liffId = meta?.getAttribute("content");
  if (!liffId) {
    throw new Error("missing_liff_id");
  }
  const liff = await waitForLiff();
  await liff.init({ liffId });
  if (!liff.isLoggedIn()) {
    liff.login({ redirectUri: globalThis.location.href });
    return null;
  }
  // Only the page of a mini app entrance is marked (src/customer/mini-app-pages.ts).
  if (meta.hasAttribute("data-mini-app") && liff.isInClient() && !(await ensureProfilePermission(liff, run))) return null;
  const idToken = liff.getIDToken();
  const accessToken = liff.getAccessToken();
  const decoded = liff.getDecodedIDToken?.();
  const nonce = typeof decoded?.nonce === "string" ? decoded.nonce : undefined;
  if (!idToken || !accessToken) {
    throw new Error("missing_tokens");
  }
  return { idToken, accessToken, nonce };
};

const MY_RESERVATIONS_TIMEOUT_MS = 15_000;

const fetchMyReservations = async (tokens) => {
  const headers = new Headers();
  headers.set("X-LINE-IdToken", tokens.idToken);
  headers.set("X-LINE-AccessToken", tokens.accessToken);
  if (tokens.nonce) headers.set("X-LINE-Nonce", tokens.nonce);
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(new Error("request_timeout")), MY_RESERVATIONS_TIMEOUT_MS);
  try {
    const response = await fetch("/api/public/my-reservations", {
      method: "GET",
      headers,
      signal: controller.signal
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      /* ignore */
    }
    return { status: response.status, body };
  } finally {
    globalThis.clearTimeout(timer);
  }
};

const formatJst = (iso) => {
  if (typeof iso !== "string") return "";
  try {
    return new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    }).format(new Date(iso));
  } catch {
    return iso;
  }
};

const talkLink = (url) => {
  if (!url) return [];
  const nav = document.createElement("p");
  nav.className = "page-nav";
  const link = document.createElement("a");
  link.href = url;
  link.textContent = "公式LINEのトークを開く";
  nav.append(link);
  return [nav];
};

const renderReservations = (reservations, lineTalkUrl) => {
  if (!list) return;
  list.removeAttribute("aria-busy");
  list.replaceChildren();
  if (!Array.isArray(reservations) || reservations.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "現在ご利用可能な予約はありません。";
    // The API omits expired and unapproved applications, so an empty list needs context.
    const notice = document.createElement("p");
    notice.className = "muted";
    notice.textContent =
      "お申し込みから24時間以内（それより前にご予約の時間が終わる場合は、その時点まで）に店舗で確認できない場合、お申し込みは自動的に取り消されます。承認されなかったお申し込みや期限切れのお申し込みは、「予約の確認」の一覧には表示されません。ご不明な点は、公式LINEのトークからお問い合わせください。";
    list.append(empty, notice, ...talkLink(lineTalkUrl));
    return;
  }
  const guidance = document.createElement("p");
  guidance.className = "muted change-guidance";
  guidance.textContent =
    "ご予約の変更・キャンセルをご希望の場合は、お手数ですが当店公式LINEのトークからご連絡くださいませ。";
  list.append(guidance, ...talkLink(lineTalkUrl));
  for (const reservation of reservations) {
    list.append(renderReservation(reservation));
  }
};

// メニュー名スナップショットの表示用変換。public/app.js の displayServiceSnapshot
// と同一契約: カテゴリ prefix を除去、「メンズ｜」のみ保持、末尾時間は不変、
// " / " 連結は分割して各要素に適用。
const displayServiceSnapshot = (name) =>
  String(name ?? "")
    .split(" / ")
    .map((segment) => {
      if (segment.startsWith("メンズ｜")) return segment;
      const separator = segment.indexOf("｜");
      return separator === -1 ? segment : segment.slice(separator + 1);
    })
    .join(" / ");

const renderReservation = (reservation) => {
  const panel = document.createElement("article");
  panel.className = "panel surface";
  panel.dataset.reservationId = String(reservation.id ?? "");

  const title = document.createElement("h2");
  title.textContent = `${reservation.storeName ?? ""} / ${displayServiceSnapshot(reservation.serviceName ?? "")}`;
  panel.append(title);

  const startEl = document.createElement("p");
  startEl.className = "meta";
  // endAt includes cleanup time and is not the customer's appointment finish time.
  startEl.textContent = `開始: ${formatJst(reservation.startAt)}`;
  panel.append(startEl);

  const statusEl = document.createElement("p");
  statusEl.className = "meta";
  const badge = document.createElement("span");
  badge.className = "badge";
  if (reservation.status === "pending_approval") badge.classList.add("pending");
  badge.textContent = STATUS_LABEL[reservation.status] ?? reservation.status ?? "";
  statusEl.append(badge);
  panel.append(statusEl);

  return panel;
};

const bootstrap = async (tokensInput) => {
  if (retryButton.disabled) return;
  newestRun += 1;
  const number = newestRun;
  const before = listsShown;
  const run = { isNewest: () => number === newestRun, isOvertaken: () => listsShown !== before };
  retryButton.disabled = true;
  list?.setAttribute("aria-busy", "true");
  list?.replaceChildren();
  setStatus("読み込み中…");
  try {
    const tokens = tokensInput ?? (await initLiff(run));
    if (!tokens) return;
    const { status: code, body } = await fetchMyReservations(tokens);
    if (run.isOvertaken()) return;
    if (code !== 200 || !body?.ok) {
      if (run.isNewest()) showError(body?.reason ?? (code >= 400 && code < 500 ? "invalid_request" : "network_error"));
      return;
    }
    setStatus("", null);
    renderReservations(body.reservations, body.lineTalkUrl);
    retryButton.hidden = true;
    listsShown += 1;
  } catch (error) {
    if (run.isOvertaken() || !run.isNewest()) return;
    const reason = error instanceof Error ? error.message : "network_error";
    showError(reason);
  } finally {
    // An older run has left the button to the newest one.
    if (run.isNewest()) retryButton.disabled = false;
  }
};

retryButton.addEventListener("click", () => void bootstrap());

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => void bootstrap());
} else {
  void bootstrap();
}
