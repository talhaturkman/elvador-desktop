const http = require('http');
const https = require('https');

// 2026-12-13: Panel sockets now own immediate delivery; keep the native pending
// fallback at one minute instead of four requests per minute per signed-in PC.
const DEFAULT_POLL_INTERVAL_MS = 60000;
const DEFAULT_REMINDER_INTERVAL_MS = 300000;
// 2026-12-13: Cover at least one full 60s fallback cycle so a page-direct card
// arriving just after a poll cannot be repeated by the next native poll.
const PAGE_DIRECT_DEDUPLICATION_MS = DEFAULT_POLL_INTERVAL_MS * 2;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const CONVERSATION_SOURCE_KEYS = Object.freeze([
  'pbx_voice', 'google_business', 'web',
  'whatsapp', 'telegram', 'instagram', 'messenger', 'other'
]);
const SOURCE_ALIASES = Object.freeze({
  chat_assistant: 'web',
  web: 'web',
  web_chat: 'web',
  web_text: 'web',
  web_voice: 'web',
  voice: 'web',
  voice_assistant: 'web',
  call: 'pbx_voice',
  phone: 'pbx_voice',
  phone_call: 'pbx_voice',
  pbx: 'pbx_voice',
  pbx_call: 'pbx_voice',
  pbx_voice: 'pbx_voice',
  santral: 'pbx_voice',
  switchboard: 'pbx_voice',
  telephony: 'pbx_voice',
  asterisk: 'pbx_voice',
  netgsm: 'pbx_voice',
  netgsm_asterisk: 'pbx_voice',
  telnyx: 'pbx_voice',
  twilio_media_stream: 'pbx_voice',
  google: 'google_business',
  google_business: 'google_business',
  google_reviews: 'google_business',
  whatsapp: 'whatsapp',
  telegram: 'telegram',
  instagram: 'instagram',
  messenger: 'messenger'
});

function normalizeBranch(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(normalized) ? normalized : '';
}

function normalizeConversationSource(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return SOURCE_ALIASES[normalized] || (normalized ? 'other' : null);
}

function normalizeDeliveryPreferences(value = {}) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const configuredSources = input.sources && typeof input.sources === 'object'
    && !Array.isArray(input.sources) ? input.sources : {};
  const googleReviews = input.googleReviews && typeof input.googleReviews === 'object'
    && !Array.isArray(input.googleReviews) ? input.googleReviews : {};
  const maxRating = [1, 2, 3, 4, 5].includes(Number(googleReviews.maxRating))
    ? Number(googleReviews.maxRating)
    : 3;
  const branches = input.branches === undefined || input.branches === null
    ? null
    : Array.isArray(input.branches)
      ? [...new Set(input.branches.map(normalizeBranch).filter(Boolean))].sort().slice(0, 50)
      : null;

  // 2026-12-13: Match the shared contract: web text and voice are one policy.
  const legacyWebConfigured = configuredSources.web_text !== undefined
    || configuredSources.web_voice !== undefined;
  const webEnabled = configuredSources.web !== undefined
    ? configuredSources.web !== false
    : !legacyWebConfigured
      || (
        configuredSources.web_text !== false
        && configuredSources.web_voice !== false
      );

  return {
    sources: Object.fromEntries(CONVERSATION_SOURCE_KEYS.map((key) => [
      key, key === 'web' ? webEnabled : configuredSources[key] !== false
    ])),
    googleReviews: {
      maxRating,
      requireComment: typeof googleReviews.requireComment === 'boolean'
        ? googleReviews.requireComment
        : true
    },
    branches
  };
}

function readItemBranches(item = {}, preferredBranch = null) {
  return [...new Set([
    preferredBranch,
    item.hotel,
    item.hotelId,
    ...(Array.isArray(item.restaurantHotels) ? item.restaurantHotels : []),
    ...(Array.isArray(item.branches) ? item.branches : [])
  ].map(normalizeBranch).filter(Boolean))];
}

function readReviewHasComment(item = {}) {
  const review = item.googleReview && typeof item.googleReview === 'object'
    ? item.googleReview
    : {};
  if (typeof review.hasComment === 'boolean') return review.hasComment;
  const text = [
    review.text,
    item.reviewText,
    item.lastMessagePreview,
    item.serviceSubject,
    item.message
  ].find((value) => typeof value === 'string' && value.trim());
  return Boolean(
    text
    && !/^[1-5](?:\s*\/\s*5)?\s*★?\s*$/u.test(String(text).trim())
  );
}

function deliveryAllowed(preferences, { source, item = {}, branch = null }) {
  if (preferences.branches !== null) {
    const branches = readItemBranches(item, branch);
    if (!branches.length || !branches.some((value) => preferences.branches.includes(value))) {
      return false;
    }
  }

  if (!['conversation', 'liveSupport'].includes(source.category)) return true;
  const conversationSource = normalizeConversationSource(
    item.channel || item.conversationSource || item.source
  ) || 'other';
  if (preferences.sources[conversationSource] === false) return false;

  if (conversationSource === 'google_business') {
    const rating = Number(item.googleReview?.rating);
    if (preferences.googleReviews.maxRating < 5
      && (!Number.isInteger(rating)
        || rating < 1
        || rating > 5
        || rating > preferences.googleReviews.maxRating)) {
      return false;
    }
    if (preferences.googleReviews.requireComment && !readReviewHasComment(item)) {
      return false;
    }
  }

  return true;
}

function filteredSourceEntries(source, preferences) {
  const conversationFiltered = ['conversation', 'liveSupport'].includes(source.category)
    && (
      Object.values(preferences.sources).some((enabled) => !enabled)
      || preferences.googleReviews.maxRating < 5
      || preferences.googleReviews.requireComment
    );
  const branchFiltered = preferences.branches !== null;
  const items = Array.isArray(source.items) ? source.items : [];
  if (!branchFiltered && !conversationFiltered) {
    return { entries: items.map((item, index) => ({ source, item, index })), count: source.count };
  }

  const summaries = Array.isArray(source.branchSummaries)
    ? source.branchSummaries
    : [];
  if (summaries.length > 0 && summaries.some((summary) => summary?.newestItem)) {
    const byKey = new Map();
    let filteredCount = 0;
    summaries.forEach((summary, index) => {
      const item = summary?.newestItem;
      if (!item || !deliveryAllowed(preferences, {
        source,
        item: { ...item, channel: item.channel || summary.source },
        branch: summary.branch
      })) {
        return;
      }
      filteredCount += Number(summary.count) || 0;
      const key = getPendingItemKey(
        source.key || `${source.category}:${source.tab}`,
        item,
        index
      );
      if (!byKey.has(key)) {
        byKey.set(key, {
          source: { ...source, count: Number(summary.count) || 1 },
          item,
          index
        });
      }
    });
    return { entries: [...byKey.values()], count: filteredCount };
  }

  const entries = items.map((item, index) => ({ source, item, index }))
    .filter(({ item }) => deliveryAllowed(preferences, { source, item }));
  return { entries, count: entries.length };
}

const CATEGORY_COPY = {
  liveSupport: { title: 'Destek Bildirimi', label: 'destek talebi', sourceLabel: 'Destek', sourceInitials: 'DS' },
  reservation: { title: 'Rezervasyon Bildirimi', label: 'rezervasyon talebi', sourceLabel: 'Rezervasyon', sourceInitials: 'RZ' },
  housekeeping: { title: 'Kat Hizmetleri Bildirimi', label: 'kat hizmetleri talebi', sourceLabel: 'Kat Hizmeti', sourceInitials: 'HK' },
  technic: { title: 'Teknik Bildirimi', label: 'teknik talep', sourceLabel: 'Teknik', sourceInitials: 'TK' },
  orders: { title: 'Sipariş Bildirimi', label: 'sipariş talebi', sourceLabel: 'Sipariş', sourceInitials: 'SP' },
  ordersReservations: { title: 'Masa Rezervasyonu Bildirimi', label: 'masa rezervasyonu', sourceLabel: 'Yemek Rez.', sourceInitials: 'MR' },
  upsell: { title: 'Upsell Bildirimi', label: 'upsell talebi', sourceLabel: 'Upsell', sourceInitials: 'UP' },
  spa: { title: 'Spa Bildirimi', label: 'spa talebi', sourceLabel: 'Spa', sourceInitials: 'SP' },
  lostAndFound: { title: 'Kayıp Eşya Bildirimi', label: 'kayıp eşya talebi', sourceLabel: 'Kayıp Eşya', sourceInitials: 'KE' },
  conversation: { title: 'Sohbet Bildirimi', label: 'sohbet bildirimi', sourceLabel: 'Sohbet', sourceInitials: 'SH' }
};

function coerceTimestampMs(value) {
  if (!value) {
    return null;
  }

  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function getPendingItemKey(sourceKey, item, index) {
  const requestId = String(item?.id || item?.requestId || '').trim();
  return requestId
    ? `${sourceKey}:${requestId}`
    : `${sourceKey}:unknown:${item?.requestedAt || index}`;
}

function buildSourceUrl(brand, tab) {
  const brandPart = String(brand || '').trim();
  const tabPart = String(tab || '').trim();
  const adminPath = brandPart ? `/${brandPart}/admin` : '/admin';
  return tabPart ? `${adminPath}?tab=${encodeURIComponent(tabPart)}` : adminPath;
}

function formatHousekeepingSubject(value) {
  const subject = String(value || '')
    .trim()
    .replace(/^(?:odama|odaya|odam için)\s+/i, '')
    .replace(/[\s,.!?]+$/, '')
    .replace(/^(.+?)\s+(?:istiyorum|isterim|rica(?:\s+ediyorum|\s+ederim)?)\s+(\d+)\s*(?:adet|tane)\b/i, '$2 Adet $1')
    .replace(/\s+(?:(?:gönder|getir|ver)(?:ilmesini|ilmesi|ilebilir\s+misiniz|ebilir\s+misiniz|ir\s+misiniz|in)?|rica(?:\s+ediyorum|\s+ederim)?|istiyorum|isterim|lütfen|lazım(?:\s+ya)?|lazim(?:\s+ya)?|gerekiyor|gerekli)$/i, '')
    .trim();

  return subject
    .split(/\s+/)
    .map((word) => word.toLocaleLowerCase('tr-TR') === 'wc'
      ? 'WC'
      : `${word.charAt(0).toLocaleUpperCase('tr-TR')}${word.slice(1).toLocaleLowerCase('tr-TR')}`)
    .join(' ');
}

function buildServiceDetailLabel(item, category) {
  const rawSubject = String(item?.serviceSubject || '').trim();
  const serviceSubject = category === 'housekeeping'
    ? formatHousekeepingSubject(rawSubject)
    : rawSubject;
  return serviceSubject;
}

function getReservationGuestName(item) {
  const directName = String(
    item?.guestName
    || item?.fullName
    || item?.customerName
    || item?.guest?.fullName
    || item?.guest?.guestName
    || item?.guest?.name
    || item?.customer?.fullName
    || item?.customer?.name
    || item?.reservation?.guestName
    || item?.reservation?.fullName
    || item?.restaurantReservation?.guestName
    || item?.restaurantReservation?.fullName
    || ''
  ).trim();
  if (directName) {
    return directName;
  }

  const summary = String(
    item?.notificationSummary
    || item?.translatedMessage
    || item?.message
    || item?.description
    || ''
  );
  return String(summary.match(/(?:^|\||\s)(?:name=|Guest:\s*)([^|\r\n]+)/i)?.[1] || '').trim();
}

function requestPendingSummary(apiBaseUrl, token) {
  return new Promise((resolve, reject) => {
    let requestUrl;
    try {
      requestUrl = new URL(`${apiBaseUrl}/api/admin/desktop-notifications/pending`);
    } catch (_) {
      reject(new Error('pending_url_invalid'));
      return;
    }

    const transport = requestUrl.protocol === 'https:' ? https : requestUrl.protocol === 'http:' ? http : null;
    if (!transport) {
      reject(new Error('pending_protocol_unsupported'));
      return;
    }

    const request = transport.request(requestUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      }
    }, (response) => {
      const statusCode = Number(response.statusCode || 0);
      if (statusCode < 200 || statusCode >= 300) {
        response.resume();
        reject(new Error(`${statusCode === 401 || statusCode === 403 ? 'auth' : 'http'}_${statusCode || 'unknown'}`));
        return;
      }

      let totalBytes = 0;
      const chunks = [];
      response.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          request.destroy(new Error('pending_response_too_large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('pending_response_aborted')));
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (_) {
          reject(new Error('pending_json_invalid'));
        }
      });
    });

    const timeout = setTimeout(() => {
      request.destroy(new Error('pending_request_timeout'));
    }, REQUEST_TIMEOUT_MS);
    request.on('close', () => clearTimeout(timeout));
    request.on('error', reject);
    request.end();
  });
}

function createDesktopPendingPoller({
  apiBaseUrl,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  reminderIntervalMs = DEFAULT_REMINDER_INTERVAL_MS,
  showNotification,
  dismissNotification = () => {},
  writeLog = () => {},
  onStateChange = () => {}
}) {
  let authToken = null;
  let brand = null;
  let timerId = null;
  let inFlight = false;
  let stopped = true;
  let hasCompletedInitialPoll = false;
  let previousSources = new Map();
  let previousPendingItemKeys = new Map();
  let previousRawPendingItemKeys = new Map();
  let lastNotificationAtById = new Map();
  let recentlyDirectNotifiedAtById = new Map();
  let acknowledgedPendingIds = new Set();
  let lastError = null;
  let lastPollAt = null;
  let lastTotalPending = 0;
  let notificationPreferences = normalizeDeliveryPreferences();
  let notificationPreferencesLoaded = true;

  function emitState() {
    onStateChange({
      active: Boolean(authToken) && !stopped,
      brand,
      lastError,
      lastPollAt,
      pollIntervalMs,
      reminderIntervalMs,
      totalPending: lastTotalPending,
      notificationPreferencesLoaded,
      branchFilterActive: notificationPreferences.branches !== null
    });
  }

  function clearTimer() {
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }
  }

  function scheduleNext(delayMs = pollIntervalMs) {
    clearTimer();
    if (stopped || !authToken) {
      emitState();
      return;
    }

    timerId = setTimeout(() => {
      void poll();
    }, delayMs);
    emitState();
  }

  function pruneRecentlyDirectNotified(now = Date.now()) {
    for (const [notificationId, notifiedAt] of recentlyDirectNotifiedAtById.entries()) {
      if (now - notifiedAt > PAGE_DIRECT_DEDUPLICATION_MS) {
        recentlyDirectNotifiedAtById.delete(notificationId);
      }
    }
  }

  function makeNotification(source, item, totalBrand) {
    const copy = CATEGORY_COPY[source.category] || CATEGORY_COPY.liveSupport;
    const sourceKey = source.key || `${source.category}:${source.tab}`;
    const notificationId = getPendingItemKey(sourceKey, item, 0);
    return {
      id: notificationId,
      category: source.category,
      sourceLabel: copy.sourceLabel,
      sourceInitials: copy.sourceInitials,
      count: 1,
      oldestRequestedAt: item?.requestedAt || item?.createdAt || source.oldestRequestedAt,
      roomNumber: item?.roomNumber || null,
      guestName: ['reservation', 'ordersReservations'].includes(source.category)
        ? getReservationGuestName(item)
        : item?.guestName || null,
      requestId: item?.id || item?.requestId || null,
      detailLabel: buildServiceDetailLabel(item, source.category),
      reservationLocation: item?.reservationLocation || null,
      acknowledgementKey: notificationId,
      title: copy.title,
      body: `${source.count} bekleyen ${copy.label}`,
      url: buildSourceUrl(totalBrand, source.tab),
      persist: true
    };
  }

  function showPendingNotifications(entries, totalBrand) {
    return entries.map(({ source, item }) => showNotification(
      makeNotification(source, item, totalBrand)
    ));
  }

  async function poll() {
    if (inFlight || stopped || !authToken) {
      scheduleNext();
      return;
    }
    if (!notificationPreferencesLoaded) {
      scheduleNext();
      return;
    }

    inFlight = true;
    const startedAt = Date.now();
    const previousError = lastError;

    try {
      const payload = await requestPendingSummary(apiBaseUrl, authToken);
      const sources = Array.isArray(payload.sources) ? payload.sources : [];
      const nextSources = new Map();
      const nextPendingItemKeys = new Map();
      const nextRawPendingItemKeys = new Map();
      const newPendingEntries = [];
      const directBridgeSuppressedIds = [];
      const now = Date.now();
      pruneRecentlyDirectNotified(now);
      let totalPending = 0;

      sources.forEach((source) => {
        const sourceKey = source.key || `${source.category}:${source.tab}`;
        const filtered = filteredSourceEntries(source, notificationPreferences);
        const nextCount = Math.max(0, Number(filtered.count) || 0);
        const previousItemKeys = previousPendingItemKeys.get(sourceKey) || new Set();
        const previousRawItemKeys = previousRawPendingItemKeys.get(sourceKey) || new Set();
        const sourceItemKeys = new Set();
        const rawSourceItemKeys = new Set();
        const rawItems = [
          ...(Array.isArray(source.items) ? source.items : []),
          ...(Array.isArray(source.branchSummaries)
            ? source.branchSummaries.map((summary) => summary?.newestItem).filter(Boolean)
            : [])
        ];
        rawItems.forEach((item, index) => {
          rawSourceItemKeys.add(getPendingItemKey(sourceKey, item, index));
        });
        nextSources.set(sourceKey, { category: source.category, count: nextCount });
        filtered.entries.forEach((entry) => {
          const filteredSource = entry.source;
          const item = entry.item;
          const index = entry.index;
          const itemKey = getPendingItemKey(sourceKey, item, index);
          sourceItemKeys.add(itemKey);
          const directlyNotifiedAt = recentlyDirectNotifiedAtById.get(itemKey) || 0;
          const recentlyNotifiedByPage = now - directlyNotifiedAt <= PAGE_DIRECT_DEDUPLICATION_MS;
          const newlyObserved = !previousRawItemKeys.has(itemKey);
          if (hasCompletedInitialPoll && !previousItemKeys.has(itemKey)
              && newlyObserved && !recentlyNotifiedByPage) {
            newPendingEntries.push({ source: filteredSource, item, index });
          } else if (hasCompletedInitialPoll && !previousItemKeys.has(itemKey)
              && newlyObserved && recentlyNotifiedByPage) {
            // 2026-08-21: The panel bridge and native poller can observe one request seconds apart.
            // Preserve the first desktop alert; treating the poll result as new caused a second
            // bottom-right reservation overlay for the same request ID.
            directBridgeSuppressedIds.push(itemKey);
            lastNotificationAtById.set(itemKey, directlyNotifiedAt);
          }
        });
        nextPendingItemKeys.set(sourceKey, sourceItemKeys);
        nextRawPendingItemKeys.set(sourceKey, rawSourceItemKeys);
        totalPending += nextCount;

        for (const previousItemKey of previousItemKeys) {
          if (!sourceItemKeys.has(previousItemKey)) {
            dismissNotification({ id: previousItemKey, category: source.category });
            lastNotificationAtById.delete(previousItemKey);
            acknowledgedPendingIds.delete(previousItemKey);
            writeLog('pending notification resolved', { notificationId: previousItemKey, category: source.category });
          }
        }
      });

      for (const [sourceKey, previousSource] of previousSources.entries()) {
        const nextSource = nextSources.get(sourceKey);
        if (!nextSource || nextSource.count <= 0) {
          for (const notificationId of previousPendingItemKeys.get(sourceKey) || []) {
            dismissNotification({ id: notificationId, category: previousSource.category });
            lastNotificationAtById.delete(notificationId);
            acknowledgedPendingIds.delete(notificationId);
            writeLog('pending notification resolved', { notificationId, category: previousSource.category });
          }
        }
      }

      const allPendingEntries = sources.flatMap((source) => (
        filteredSourceEntries(source, notificationPreferences).entries
      ));
      const reminderEntries = allPendingEntries.filter(({ source, item, index }) => {
        const sourceKey = source.key || `${source.category}:${source.tab}`;
        const notificationId = getPendingItemKey(sourceKey, item, index);
        const lastNotificationAt = lastNotificationAtById.get(notificationId) || 0;
        return !acknowledgedPendingIds.has(notificationId)
          && now - lastNotificationAt >= reminderIntervalMs;
      });
      const reminderDue = reminderEntries.length > 0;
      if (newPendingEntries.length > 0) {
        showPendingNotifications(newPendingEntries, payload.brand || brand);
        newPendingEntries.forEach(({ source, item, index = 0 }) => {
          const sourceKey = source.key || `${source.category}:${source.tab}`;
          lastNotificationAtById.set(getPendingItemKey(sourceKey, item, index), now);
        });
      }

      if (reminderDue) {
        // 2026-08-21: A reminder belongs to the panel's single sound path.
        // The desktop poller used to turn the same pending request into a second
        // chime plus a new bottom-right overlay; it now records the candidate
        // only, so cards are reserved for requests that are newly observed.
        reminderEntries.forEach(({ source, item, index = 0 }) => {
          const sourceKey = source.key || `${source.category}:${source.tab}`;
          lastNotificationAtById.set(getPendingItemKey(sourceKey, item, index), now);
        });
      }

      writeLog('pending poll', {
        pid: process.pid,
        totalPending,
        durationMs: Date.now() - startedAt,
        notificationPreferencesLoaded,
        branchFilterActive: notificationPreferences.branches !== null,
        trigger: newPendingEntries.length > 0
          ? 'new_request'
          : reminderDue
            ? 'reminder_panel_only'
            : 'none',
        sources: sources.map((source) => ({ key: source.key || `${source.category}:${source.tab}`, category: source.category, count: Number(source.count) || 0 })),
        newPendingIds: newPendingEntries.map(({ source, item, index }) => getPendingItemKey(source.key || `${source.category}:${source.tab}`, item, index)),
        reminderIds: reminderEntries.map(({ source, item, index }) => getPendingItemKey(source.key || `${source.category}:${source.tab}`, item, index)),
        directBridgeSuppressedIds
      });

      previousSources = nextSources;
      previousPendingItemKeys = nextPendingItemKeys;
      previousRawPendingItemKeys = nextRawPendingItemKeys;
      brand = payload.brand || brand;
      lastPollAt = new Date().toISOString();
      lastTotalPending = totalPending;
      lastError = null;
      hasCompletedInitialPoll = true;
      if (previousError) {
        writeLog('pending poll recovered', { previousError, brand, durationMs: Date.now() - startedAt });
      }
    } catch (error) {
      lastError = error?.message || 'poll_failed';
      if (lastError !== previousError) {
        writeLog('pending poll failed', {
          error: lastError,
          brand,
          durationMs: Date.now() - startedAt,
          arch: process.arch,
          nodeVersion: process.versions.node
        });
      }
      if (lastError.startsWith('auth_')) {
        authToken = null;
        previousSources = new Map();
        previousPendingItemKeys = new Map();
        previousRawPendingItemKeys = new Map();
        lastNotificationAtById = new Map();
        acknowledgedPendingIds = new Set();
        lastTotalPending = 0;
        hasCompletedInitialPoll = false;
      }
    } finally {
      inFlight = false;
      scheduleNext(lastError ? Math.min(pollIntervalMs * 2, 60000) : pollIntervalMs);
    }
  }

  function start(session = {}) {
    const nextToken = String(session.token || '').trim();
    if (!nextToken) {
      stop();
      return;
    }

    const tokenChanged = nextToken !== authToken;
    const hasDeliveryPreferenceSignal = typeof session.desktopNotificationPreferencesLoaded === 'boolean'
      || Object.prototype.hasOwnProperty.call(session, 'desktopNotificationPreferences');
    authToken = nextToken;
    brand = session.brand || session.user?.brand || brand;
    stopped = false;
    lastError = null;

    if (tokenChanged) {
      previousSources = new Map();
      previousPendingItemKeys = new Map();
      previousRawPendingItemKeys = new Map();
      lastNotificationAtById = new Map();
      acknowledgedPendingIds = new Set();
      lastTotalPending = 0;
      hasCompletedInitialPoll = false;
      if (hasDeliveryPreferenceSignal) {
        notificationPreferences = normalizeDeliveryPreferences(
          session.desktopNotificationPreferences
        );
        notificationPreferencesLoaded = session.desktopNotificationPreferencesLoaded === true;
      } else {
        // Older panel bundles do not carry delivery preferences. Preserve their
        // original all-branches behavior until an updated page signals a policy.
        notificationPreferences = normalizeDeliveryPreferences();
        notificationPreferencesLoaded = true;
      }
    } else if (hasDeliveryPreferenceSignal) {
      // 2026-12-13: Account preferences narrow the independent native fallback
      // too; otherwise a branch/source disabled in the panel can return at poll time.
      setNotificationPreferences(
        session.desktopNotificationPreferences,
        session.desktopNotificationPreferencesLoaded === true
      );
    }

    scheduleNext(200);
  }

  function stop() {
    stopped = true;
    authToken = null;
    previousSources = new Map();
    previousPendingItemKeys = new Map();
    previousRawPendingItemKeys = new Map();
    lastNotificationAtById = new Map();
    acknowledgedPendingIds = new Set();
    lastTotalPending = 0;
    hasCompletedInitialPoll = false;
    notificationPreferences = normalizeDeliveryPreferences();
    notificationPreferencesLoaded = false;
    clearTimer();
    emitState();
  }

  function getState() {
    return {
      active: Boolean(authToken) && !stopped,
      brand,
      lastError,
      lastPollAt,
      pollIntervalMs,
      reminderIntervalMs,
      totalPending: lastTotalPending,
      notificationPreferencesLoaded,
      branchFilterActive: notificationPreferences.branches !== null
    };
  }

  function setNotificationPreferences(value, loaded = true) {
    const nextPreferences = normalizeDeliveryPreferences(value);
    const nextLoaded = loaded === true;
    const changed = JSON.stringify(nextPreferences) !== JSON.stringify(notificationPreferences)
      || nextLoaded !== notificationPreferencesLoaded;
    notificationPreferences = nextPreferences;
    notificationPreferencesLoaded = nextLoaded;
    if (changed) {
      writeLog('notification delivery preferences applied', {
        loaded: nextLoaded,
        branchFilterActive: nextPreferences.branches !== null,
        sourceFilterCount: CONVERSATION_SOURCE_KEYS.filter(
          (key) => nextPreferences.sources[key] === false
        ).length
      });
      if (!stopped && authToken && nextLoaded) scheduleNext(200);
    }
    return {
      ok: true,
      loaded: nextLoaded,
      branchFilterActive: nextPreferences.branches !== null
    };
  }

  function acknowledgePendingNotification({ id, requestId, category } = {}) {
    const notificationId = String(id || '').trim();
    const normalizedRequestId = String(requestId || '').trim();
    const normalizedCategory = String(category || '').trim();
    const matchedIds = new Set();

    if (notificationId) {
      matchedIds.add(notificationId);
    }

    if (normalizedRequestId) {
      for (const [sourceKey, itemKeys] of previousPendingItemKeys.entries()) {
        const source = previousSources.get(sourceKey);
        if (normalizedCategory && source?.category !== normalizedCategory) {
          continue;
        }
        for (const itemKey of itemKeys) {
          if (itemKey.endsWith(`:${normalizedRequestId}`)) {
            matchedIds.add(itemKey);
          }
        }
      }
    }

    for (const matchedId of matchedIds) {
      acknowledgedPendingIds.add(matchedId);
    }

    if (matchedIds.size > 0) {
      writeLog('pending notification reminders suppressed after acknowledgement', {
        notificationIds: Array.from(matchedIds),
        category: normalizedCategory || null
      });
    }

    return { suppressedCount: matchedIds.size };
  }

  function registerDirectNotification({ id, requestId } = {}) {
    const notificationId = String(id || requestId || '').trim();
    if (!notificationId) {
      return { registered: false, reason: 'notification_id_missing' };
    }

    const notifiedAt = Date.now();
    pruneRecentlyDirectNotified(notifiedAt);
    recentlyDirectNotifiedAtById.set(notificationId, notifiedAt);
    writeLog('pending poller direct bridge registered', { notificationId });
    return { registered: true, notificationId };
  }

  return {
    start,
    stop,
    poll,
    acknowledgePendingNotification,
    registerDirectNotification,
    setNotificationPreferences,
    getState
  };
}

module.exports = {
  createDesktopPendingPoller
};
