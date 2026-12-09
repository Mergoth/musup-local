const state = {
  status: null,
  settings: null,
  chats: [],
  ipasenAccounts: [],
  ipasenSettings: null,
  ipasenHealth: null,
  events: [],
  summaries: [],
  promptTemplate: null,
  promptVersions: [],
  auth: {
    configured: false,
    authenticated: false,
  },
  view: "monitor",
  chatScope: "all",
  summaryScope: "all",
  digestTimes: [],
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const views = new Set(["whatsapp", "ipasen", "config", "summaries", "monitor"]);
const viewTitles = {
  whatsapp: "Whatsapp",
  ipasen: "iPasen",
  config: "Config",
  summaries: "Summaries",
  monitor: "Monitor",
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    credentials: "same-origin",
    ...options,
  });

  if (!response.ok) {
    const text = await response.text();
    if (response.status === 401) {
      state.auth.authenticated = false;
      showAuthScreen();
    }
    throw new Error(text || `Request failed: ${response.status}`);
  }

  return response.json();
}

async function authApi(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    credentials: "same-origin",
    ...options,
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error(body.error || text || `Request failed: ${response.status}`);
  }
  return body;
}

function setAppAuthenticated(authenticated) {
  state.auth.authenticated = authenticated;
  $(".app-shell").classList.toggle("auth-hidden", !authenticated);
  $("#auth-screen").classList.toggle("active", !authenticated);
}

function showAuthScreen() {
  const setupMode = !state.auth.configured;
  $("#auth-title").textContent = setupMode ? "Set admin password" : "Sign in";
  $("#auth-subtitle").textContent = setupMode
    ? "Create the local admin password"
    : "Admin access";
  $("#auth-submit").textContent = setupMode ? "Set password" : "Continue";
  $("#auth-password").autocomplete = setupMode ? "new-password" : "current-password";
  $("#auth-password").value = "";
  $("#auth-result").textContent = "";
  setAppAuthenticated(false);
  $("#auth-password").focus();
}

async function initAuth() {
  const auth = await authApi("/api/auth/status");
  state.auth = {
    configured: Boolean(auth.configured),
    authenticated: Boolean(auth.authenticated),
  };

  if (!state.auth.authenticated) {
    showAuthScreen();
    return false;
  }

  setAppAuthenticated(true);
  return true;
}

function getViewFromHash() {
  const view = window.location.hash.replace(/^#/, "");
  return views.has(view) ? view : "whatsapp";
}

function setView(view, updateHash = true) {
  if (!views.has(view)) view = "whatsapp";
  state.view = view;
  $$(".view").forEach((el) =>
    el.classList.toggle("active", el.id === `view-${view}`),
  );
  $$(".nav-item").forEach((el) =>
    el.classList.toggle("active", el.dataset.view === view),
  );
  $("#page-title").textContent = viewTitles[view] || view[0].toUpperCase() + view.slice(1);
  if (updateHash && window.location.hash !== `#${view}`) {
    window.history.replaceState(null, "", `#${view}`);
  }
}

function renderStatus() {
  const runtime = state.status?.runtime;
  const connection = runtime?.whatsapp?.connection || "starting";
  const digest = runtime?.digest || {};
  const activity = runtime?.activity || {};
  const chatStats = state.status?.chatStats || {};
  const pill = $("#connection-pill");

  $("#connection-label").textContent = connection.replace("_", " ");
  pill.textContent = connection;
  pill.className = "pill";
  pill.classList.add(
    connection === "open" ? "ok" : connection === "qr" ? "warn" : "neutral",
  );

  $("#metric-detected").textContent = runtime?.counters?.detectedChats ?? 0;
  $("#metric-saved").textContent = runtime?.counters?.savedMessages ?? 0;
  $("#metric-skipped").textContent = runtime?.counters?.skippedMessages ?? 0;
  $("#metric-last-saved").textContent = relativeTime(
    activity.lastSavedMessageAt,
  );
  $("#summary-label").textContent = state.status?.summarizationEnabled
    ? "Enabled"
    : "Disabled";
  $("#digest-status").textContent = digest.running
    ? "Running"
    : digest.lastStatus
      ? digest.lastStatus
      : "Never";
  $("#digest-next-run").textContent = formatDateTimeWithZone(
    digest.nextScheduledAt,
  );
  $("#digest-duration").textContent =
    typeof digest.lastDurationMs === "number"
      ? `${digest.lastDurationMs} ms`
      : "-";
  $("#digest-reason").textContent =
    digest.lastError ||
    digest.lastReason ||
    "Summarization runs only when enabled and configured.";
  $("#app-uptime").textContent = formatDuration(
    state.status?.uptimeSeconds || 0,
  );
  $("#app-started").textContent = formatDate(runtime?.startedAt);
  $("#whatsapp-changed").textContent = relativeTime(
    runtime?.whatsapp?.lastChangeAt,
  );
  const sources = state.status?.sources || {};
  $("#source-health-whatsapp").textContent = sources.whatsapp
    ? `${sources.whatsapp.state}${sources.whatsapp.detail ? ` · ${sources.whatsapp.detail}` : ""}`
    : connection;
  $("#source-health-ipasen").textContent = sources.ipasen
    ? `${sources.ipasen.state}${sources.ipasen.detail ? ` · ${sources.ipasen.detail}` : ""}`
    : "needs_setup";
  $("#ipasen-last-sync-summary").textContent = formatIpasenSyncCounts(sources.ipasen?.lastSync);
  $("#monitor-chat-total").textContent = chatStats.total ?? 0;
  $("#monitor-chat-subscribed").textContent = chatStats.subscribed ?? 0;
  $("#monitor-chat-types").textContent =
    `${chatStats.groups ?? 0} / ${chatStats.contacts ?? 0}`;
  const latestBackfill = state.status?.backfills?.[0];
  $("#monitor-last-backfill").textContent = latestBackfill
    ? `${latestBackfill.status} · ${latestBackfill.savedMessages ?? 0}/${latestBackfill.receivedMessages ?? 0}`
    : "-";

  $(".qr-panel").classList.toggle("connected", connection === "open");
  const qrBox = $("#qr-box");
  qrBox.innerHTML = "";
  if (state.status?.qrAvailable) {
    const img = document.createElement("img");
    img.src = `/api/qr?ts=${Date.now()}`;
    img.alt = "WhatsApp login QR";
    qrBox.append(img);
  } else {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent =
      connection === "open"
        ? "WhatsApp is connected."
        : "QR code will appear here when WhatsApp needs login.";
    qrBox.append(empty);
  }
}

function renderSettings() {
  if (!state.settings) return;

  $("#summarization-enabled").checked = Boolean(
    state.settings.summarizationEnabled,
  );
  $("#summary-language").value = state.settings.summaryLanguage || "Russian";
  if (
    !state.familyProfile ||
    !$("#save-family-profile-button").classList.contains("dirty")
  ) {
    state.familyProfile = cloneFamilyProfile(state.settings.familyProfile);
    renderFamilyProfile();
  }
  $("#whatsapp-delivery-enabled").checked = Boolean(
    state.settings.whatsappDeliveryEnabled,
  );
  renderWhatsappDeliveryTargets();
  $("#telegram-enabled").checked = Boolean(state.settings.telegramEnabled);
  const storedDigestTimes = normalizeDigestTimes(
    state.settings.digestTimes?.length
      ? state.settings.digestTimes
      : cronToTimes(state.settings.digestCron || "0 0 9,18 * * ?"),
  );
  state.digestTimes = convertStoredTimesToBrowser(
    storedDigestTimes,
    state.settings.digestTimezone || getBrowserTimezone(),
  );
  renderScheduleTimes();
  if (!state.modelDraft || !$("#save-llm-button").classList.contains("dirty")) {
    state.modelDraft = loadModelDraft(state.settings);
  }
  showModelFields(state.modelTab);
  const telegramTokenSet = Boolean(state.settings.telegramBotTokenSet);
  $("#telegram-bot-token").value = "";
  $("#telegram-bot-token").placeholder = secretPlaceholder(telegramTokenSet);
  $("#clear-telegram-token-button").disabled = !telegramTokenSet;
  $("#telegram-chat-ids").value = (state.settings.telegramChatIds || []).join(", ");
  const missing = getMissingSummarySettings(state.settings);
  $("#settings-readiness").textContent = missing.length
    ? `Missing: ${missing.join(", ")}`
    : "";
}

function renderWhatsappDeliveryTargets() {
  const select = $("#whatsapp-delivery-chat");
  const selectedJid = state.settings?.whatsappDeliveryChatJid || "";
  select.innerHTML = "";

  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Select a chat";
  placeholder.selected = !selectedJid;
  select.append(placeholder);

  for (const chat of state.chats) {
    const option = document.createElement("option");
    option.value = chat.jid;
    option.textContent = `${chat.name || chat.jid} · ${chat.type}${
      chat.subscribed ? " · subscribed source" : ""
    }`;
    option.disabled = Boolean(chat.subscribed);
    option.selected = chat.jid === selectedJid;
    select.append(option);
  }

  const selectedChat = state.chats.find((chat) => chat.jid === selectedJid);
  const hint = $("#whatsapp-delivery-hint");
  if (selectedChat?.subscribed) {
    hint.textContent = "Selected target is subscribed and cannot receive digests.";
  } else if (state.chats.length === 0) {
    hint.textContent = "Known chats will appear after WhatsApp detects them.";
  } else {
    hint.textContent = "Subscribed source chats are not valid delivery targets.";
  }
}

const modelSettingKeys = {
  digest: {
    url: "llmApiUrl",
    model: "llmModel",
    key: "llmApiKey",
    maxTokens: "llmMaxTokens",
    reasoningEffort: "llmReasoningEffort",
  },
  vision: {
    url: "visionApiUrl",
    model: "visionModel",
    key: "visionApiKey",
    maxTokens: "visionMaxTokens",
    reasoningEffort: "visionReasoningEffort",
  },
  transcription: {
    url: "transcriptionApiUrl",
    model: "transcriptionModel",
    key: "transcriptionApiKey",
    maxTokens: "transcriptionMaxTokens",
    reasoningEffort: "transcriptionReasoningEffort",
  },
};
const modelTabLabels = { digest: "Digest", vision: "Vision", transcription: "Transcription" };
const modelTabHints = {
  digest: "Writes the summary. Use ~16000 max tokens and Low reasoning for Gemini 3.5 Flash.",
  vision: "Describes pictures. Leave empty to skip pictures.",
  transcription:
    "Transcribes voice notes. Use a chat endpoint, or a URL ending in /audio/transcriptions for Whisper-style APIs. Leave empty to skip voice notes.",
};
const modelFieldInputs = {
  url: "#llm-api-url",
  model: "#llm-model",
  key: "#llm-api-key",
  maxTokens: "#llm-max-tokens",
  reasoningEffort: "#llm-reasoning-effort",
};
state.modelTab = "digest";
state.modelDraft = null;
state.familyProfile = null;

// Secrets are write-only: inputs start empty and an empty value keeps the stored secret.
function secretPlaceholder(isSet) {
  return isSet ? "Saved, leave empty to keep" : "Not set";
}

function loadModelDraft(settings) {
  const draft = {};
  for (const [target, keys] of Object.entries(modelSettingKeys)) {
    draft[target] = {
      url: settings[keys.url] || "",
      model: settings[keys.model] || "",
      key: "",
      maxTokens: settings[keys.maxTokens] ? String(settings[keys.maxTokens]) : "",
      reasoningEffort: settings[keys.reasoningEffort] || "",
    };
  }
  return draft;
}

function readModelFields() {
  return {
    url: $(modelFieldInputs.url).value.trim(),
    model: $(modelFieldInputs.model).value.trim(),
    key: $(modelFieldInputs.key).value,
    maxTokens: $(modelFieldInputs.maxTokens).value.trim(),
    reasoningEffort: $(modelFieldInputs.reasoningEffort).value,
  };
}

function showModelFields(target) {
  const values = state.modelDraft?.[target] || {
    url: "",
    model: "",
    key: "",
    maxTokens: "",
    reasoningEffort: "",
  };
  for (const [field, selector] of Object.entries(modelFieldInputs)) {
    $(selector).value = values[field] ?? "";
  }
  const keySet = Boolean(state.settings?.[`${modelSettingKeys[target].key}Set`]);
  $(modelFieldInputs.key).placeholder = secretPlaceholder(keySet);
  const clearKeyButton = $("#clear-llm-key-button");
  clearKeyButton.disabled = !keySet;
  clearKeyButton.setAttribute("aria-label", `Clear ${modelTabLabels[target]} API key`);
  $$(".model-tab").forEach((tab) => {
    const active = tab.dataset.modelTarget === target;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  $("#model-tab-hint").textContent = modelTabHints[target];
}

function modelSettingsPatch() {
  state.modelDraft[state.modelTab] = readModelFields();
  const patch = {};
  for (const [target, keys] of Object.entries(modelSettingKeys)) {
    patch[keys.url] = state.modelDraft[target].url;
    patch[keys.model] = state.modelDraft[target].model;
    patch[keys.key] = state.modelDraft[target].key;
    if (state.modelDraft[target].maxTokens) {
      patch[keys.maxTokens] = Number(state.modelDraft[target].maxTokens);
    }
    patch[keys.reasoningEffort] = state.modelDraft[target].reasoningEffort;
  }
  return patch;
}

function cloneFamilyProfile(raw) {
  const members = Array.isArray(raw?.members)
    ? raw.members.map((m) => ({
        name: m.name || "",
        role: m.role === "parent" ? "parent" : "child",
        age: m.age !== null && m.age !== undefined ? String(m.age) : "",
        school: m.school || "",
        className: m.className || "",
        activities: Array.isArray(m.activities)
          ? m.activities.map((a) => ({
              name: a.name || "",
              club: a.club || "",
              group: a.group || "",
              days: a.days || "",
            }))
          : [],
      }))
    : [];
  return {
    members,
    notes: raw?.notes || "",
  };
}

function renderFamilyProfile() {
  const profile = state.familyProfile || { members: [], notes: "" };
  const list = $("#family-members-list");
  list.innerHTML = "";

  if (profile.members.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state family-empty-state";
    empty.textContent = "No family members added yet. Click \"+ Add member\" to describe your children and household.";
    list.append(empty);
  } else {
    profile.members.forEach((member, mIdx) => {
      const fieldset = document.createElement("fieldset");
      fieldset.className = "family-member-card";
      fieldset.dataset.memberIndex = String(mIdx);

      const legendText = member.name ? `${member.name} (${member.role})` : `Member ${mIdx + 1}`;
      const activitiesHtml = (member.activities || [])
        .map(
          (act, aIdx) => `
          <div class="family-activity-row" data-activity-index="${aIdx}">
            <div class="family-field">
              <label for="fm-${mIdx}-act-${aIdx}-name">Activity</label>
              <input
                id="fm-${mIdx}-act-${aIdx}-name"
                name="member_${mIdx}_act_${aIdx}_name"
                type="text"
                placeholder="e.g. Taekwondo"
                value="${escapeHtml(act.name)}"
                data-fm-act-field="name"
                data-member-index="${mIdx}"
                data-activity-index="${aIdx}"
              />
            </div>
            <div class="family-field">
              <label for="fm-${mIdx}-act-${aIdx}-club">Club</label>
              <input
                id="fm-${mIdx}-act-${aIdx}-club"
                name="member_${mIdx}_act_${aIdx}_club"
                type="text"
                placeholder="Club name"
                value="${escapeHtml(act.club)}"
                data-fm-act-field="club"
                data-member-index="${mIdx}"
                data-activity-index="${aIdx}"
              />
            </div>
            <div class="family-field">
              <label for="fm-${mIdx}-act-${aIdx}-group">Group / level</label>
              <input
                id="fm-${mIdx}-act-${aIdx}-group"
                name="member_${mIdx}_act_${aIdx}_group"
                type="text"
                placeholder="Group or level"
                value="${escapeHtml(act.group)}"
                data-fm-act-field="group"
                data-member-index="${mIdx}"
                data-activity-index="${aIdx}"
              />
            </div>
            <div class="family-field">
              <label for="fm-${mIdx}-act-${aIdx}-days">Days &amp; times</label>
              <input
                id="fm-${mIdx}-act-${aIdx}-days"
                name="member_${mIdx}_act_${aIdx}_days"
                type="text"
                placeholder="e.g. Tue, Thu 18:00-19:00"
                value="${escapeHtml(act.days)}"
                data-fm-act-field="days"
                data-member-index="${mIdx}"
                data-activity-index="${aIdx}"
              />
            </div>
            <button
              type="button"
              class="secondary-button compact-button ipasen-danger-button family-remove-activity"
              data-remove-activity
              data-member-index="${mIdx}"
              data-activity-index="${aIdx}"
              aria-label="Remove activity ${aIdx + 1}"
            >Remove</button>
          </div>`,
        )
        .join("");

      fieldset.innerHTML = `
        <legend>${escapeHtml(legendText)}</legend>
        <div class="family-member-header">
          <div class="family-member-fields">
            <div class="family-field">
              <label for="fm-${mIdx}-name">Name</label>
              <input
                id="fm-${mIdx}-name"
                name="member_${mIdx}_name"
                type="text"
                placeholder="Member name"
                value="${escapeHtml(member.name)}"
                data-fm-field="name"
                data-member-index="${mIdx}"
                required
              />
            </div>
            <div class="family-field family-field-narrow">
              <label for="fm-${mIdx}-role">Role</label>
              <select
                id="fm-${mIdx}-role"
                name="member_${mIdx}_role"
                data-fm-field="role"
                data-member-index="${mIdx}"
              >
                <option value="child" ${member.role === "child" ? "selected" : ""}>Child</option>
                <option value="parent" ${member.role === "parent" ? "selected" : ""}>Parent</option>
              </select>
            </div>
            <div class="family-field family-field-age">
              <label for="fm-${mIdx}-age">Age</label>
              <input
                id="fm-${mIdx}-age"
                name="member_${mIdx}_age"
                type="text"
                inputmode="numeric"
                placeholder="Age"
                value="${escapeHtml(member.age)}"
                data-fm-field="age"
                data-member-index="${mIdx}"
              />
            </div>
            <div class="family-field">
              <label for="fm-${mIdx}-school">School</label>
              <input
                id="fm-${mIdx}-school"
                name="member_${mIdx}_school"
                type="text"
                placeholder="School name"
                value="${escapeHtml(member.school)}"
                data-fm-field="school"
                data-member-index="${mIdx}"
              />
            </div>
            <div class="family-field family-field-narrow">
              <label for="fm-${mIdx}-class">Class</label>
              <input
                id="fm-${mIdx}-class"
                name="member_${mIdx}_class"
                type="text"
                placeholder="Class"
                value="${escapeHtml(member.className)}"
                data-fm-field="className"
                data-member-index="${mIdx}"
              />
            </div>
          </div>
          <button
            type="button"
            class="secondary-button compact-button ipasen-danger-button"
            data-remove-member="${mIdx}"
          >Remove member</button>
        </div>
        <fieldset class="family-activities-group">
          <legend>Clubs &amp; activities</legend>
          <div class="family-activities-list">
            ${activitiesHtml || '<div class="row-meta">No clubs or activities yet.</div>'}
          </div>
          <button
            type="button"
            class="secondary-button compact-button family-add-activity"
            data-add-activity="${mIdx}"
          >+ Add activity</button>
        </fieldset>
      `;

      list.append(fieldset);
    });
  }

  $("#family-profile-notes").value = profile.notes || "";
}

function familyProfilePayload() {
  const profile = state.familyProfile || { members: [], notes: "" };
  return {
    members: profile.members
      .filter((m) => m.name.trim())
      .map((m) => ({
        name: m.name.trim(),
        role: m.role === "parent" ? "parent" : "child",
        age: m.age.trim() ? Number(m.age.trim()) : null,
        school: m.school.trim(),
        className: m.className.trim(),
        activities: (m.activities || [])
          .map((a) => ({
            name: a.name.trim(),
            club: a.club.trim(),
            group: a.group.trim(),
            days: a.days.trim(),
          }))
          .filter((a) => a.name || a.club || a.group || a.days),
      })),
    notes: $("#family-profile-notes").value.trim(),
  };
}

function setSaveDirty(selector, dirty) {
  const button = $(selector);
  if (button) button.classList.toggle("dirty", Boolean(dirty));
}

function clearSaveDirtyStates() {
  $$(".save-button").forEach((button) => button.classList.remove("dirty"));
}

function renderPromptTemplate() {
  const template = state.promptTemplate;
  if (!template) return;

  const sections = template.sections || {};
  const versionSelect = $("#prompt-version-select");
  versionSelect.innerHTML = "";
  for (const version of state.promptVersions) {
    const option = document.createElement("option");
    option.value = String(version.version);
    option.textContent = `v${version.version}${
      version.updatedAt ? ` - ${formatDateTimeWithZone(version.updatedAt)}` : ""
    }${version.active ? " (active)" : ""}`;
    option.selected = version.version === template.version;
    versionSelect.append(option);
  }

  $("#prompt-instructions").value = sections.instructions || "";
  $("#prompt-output-format").value = sections.outputFormat || "";
  $("#prompt-per-chat-template").value = sections.perChatTemplate || "";
  $("#prompt-transcript-intro").value = sections.transcriptIntro || "";
  $("#prompt-meta").textContent = `Version ${template.version || 1}${
    template.updatedAt ? ` · updated ${formatDateTimeWithZone(template.updatedAt)}` : ""
  }`;
}

function renderEvents() {
  const list = $("#events-list");
  list.innerHTML = "";

  if (state.events.length === 0) {
    list.innerHTML = '<div class="empty-state">No events yet.</div>';
    return;
  }

  for (const event of state.events) {
    const row = document.createElement("div");
    row.className = "event-row";
    row.innerHTML = `
      <div class="row-title">${escapeHtml(event.message)}</div>
      <div class="row-meta">${escapeHtml(event.ts)} · ${escapeHtml(event.level)} · ${escapeHtml(event.type)}</div>
    `;
    list.append(row);
  }
}

function renderSummaries() {
  const list = $("#summaries-list");
  const summaries = getVisibleSummaries();
  list.innerHTML = "";

  if (summaries.length === 0) {
    list.innerHTML = '<div class="empty-state">No summaries yet.</div>';
    return;
  }

  for (const summary of summaries) {
    const row = document.createElement("article");
    row.className = "summary-row";
    const statusClass =
      summary.status === "ok"
        ? "ok"
        : summary.status === "error"
          ? "error"
          : "warn";
    const reason = summary.error || summary.reason || "";
    const bodyText = summary.summary || "";

    row.innerHTML = `
      <div class="summary-header">
        <div>
          <div class="row-title">${formatDateTimeWithZone(summary.createdAt)}</div>
          <div class="row-meta">
            ${formatDateTimeWithZone(summary.from)} - ${formatDateTimeWithZone(summary.to)}
          </div>
        </div>
        <div class="summary-badges">
          <span class="pill ${statusClass}">${escapeHtml(summary.status)}</span>
          <span class="type-badge">${Number(summary.messageCount || 0)} messages</span>
          ${summary.pictures?.length ? `<span class="type-badge">📷 ${summary.pictures.length}</span>` : ""}
          <span class="type-badge">${summary.deliveredToTelegram ? "Telegram sent" : "Telegram off"}</span>
          <span class="type-badge">${summary.deliveredToWhatsapp ? "WhatsApp sent" : "WhatsApp off"}</span>
        </div>
      </div>
      ${reason ? `<div class="summary-reason">${escapeHtml(reason)}</div>` : ""}
      <pre class="summary-body"></pre>
    `;

    const body = row.querySelector(".summary-body");
    body.classList.toggle("empty", !bodyText);
    body.textContent = bodyText || "Empty summary";
    list.append(row);
  }
}

function getVisibleSummaries() {
  return state.summaries.filter((summary) => {
    const hasText = Boolean(summary.summary);
    if (state.summaryScope === "text") return hasText;
    if (state.summaryScope === "empty")
      return !hasText && summary.status !== "error";
    if (state.summaryScope === "errors") return summary.status === "error";
    return true;
  });
}

function renderChats() {
  const query = ($("#chat-filter").value || "").toLowerCase();
  const list = $("#chats-list");
  const chats = getVisibleChats(query);

  list.innerHTML = "";
  if (chats.length === 0) {
    list.innerHTML = '<div class="empty-state">No detected chats yet.</div>';
    return;
  }

  for (const chat of chats) {
    const row = document.createElement("div");
    row.className = "chat-row";
    row.classList.toggle("subscribed", Boolean(chat.subscribed));
    row.innerHTML = `
      <div>
        <div class="row-title">
          ${escapeHtml(chat.name || chat.jid)}
          <span class="type-badge">${escapeHtml(chat.type)}</span>
          ${chat.subscribed ? '<span class="subscribed-badge">Subscribed</span>' : ""}
        </div>
        <div class="row-meta">${escapeHtml(chat.jid)}</div>
        <div class="row-meta">
          ${chat.messageCount || 0} messages · first seen ${formatDate(chat.firstSeen)} · last seen ${formatDate(chat.lastSeen)}
        </div>
      </div>
      <div class="chat-actions">
        ${
          chat.subscribed
            ? `<button class="secondary-button compact-button" type="button" data-backfill-jid="${escapeHtml(chat.jid)}">Backfill</button>`
            : ""
        }
        <label class="switch-row chat-switch">
          <input type="checkbox" ${chat.subscribed ? "checked" : ""} data-jid="${escapeHtml(chat.jid)}" />
        </label>
      </div>
    `;
    list.append(row);
  }
}

function getVisibleChats(
  query = ($("#chat-filter").value || "").toLowerCase(),
) {
  return state.chats.filter((chat) => {
    const matchesQuery = `${chat.name} ${chat.jid} ${chat.type}`
      .toLowerCase()
      .includes(query);
    if (!matchesQuery) return false;
    if (state.chatScope === "subscribed") return Boolean(chat.subscribed);
    if (state.chatScope === "groups") return chat.type === "group";
    if (state.chatScope === "contacts") return chat.type === "contact";
    return true;
  });
}

function formatDate(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  return escapeHtml(
    date.toLocaleString(undefined, {
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }),
  );
}

function formatDateTimeWithZone(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  return escapeHtml(
    date.toLocaleString(undefined, {
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    }),
  );
}

function relativeTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatDuration(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function getMissingSummarySettings(settings) {
  const missing = [];
  if (!settings.llmApiKeySet) missing.push("LLM API key");
  if (!settings.llmApiUrl) missing.push("LLM API URL");
  if (!settings.llmModel) missing.push("LLM model");
  return missing;
}

function cronToTimes(cron) {
  const parts = String(cron || "")
    .trim()
    .split(/\s+/);
  const minute = Number(parts[1]);
  const hours = String(parts[2] || "")
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 23);

  const safeMinute =
    Number.isInteger(minute) && minute >= 0 && minute < 60 ? minute : 0;
  const safeHours = hours.length > 0 ? hours : [6, 17];

  return safeHours.map(
    (hour) =>
      `${String(hour).padStart(2, "0")}:${String(safeMinute).padStart(2, "0")}`,
  );
}

function normalizeDigestTimes(times) {
  return [...new Set(times)]
    .filter((time) => /^\d{2}:\d{2}$/.test(time))
    .filter((time) => {
      const [hour, minute] = time.split(":").map(Number);
      return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
    })
    .sort();
}

function getBrowserTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function getZonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  return Object.fromEntries(
    formatter.formatToParts(date).map((part) => [part.type, part.value]),
  );
}

function addLocalDays(parts, days) {
  const date = new Date(
    Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + days, 12, 0, 0),
  );
  return {
    year: String(date.getUTCFullYear()),
    month: String(date.getUTCMonth() + 1).padStart(2, "0"),
    day: String(date.getUTCDate()).padStart(2, "0"),
  };
}

function zonedLocalTimeToDate(localDate, time, timeZone) {
  const [hour, minute] = time.split(":").map(Number);
  const desiredUtc = Date.UTC(
    Number(localDate.year),
    Number(localDate.month) - 1,
    Number(localDate.day),
    hour,
    minute,
    0,
    0,
  );
  let guess = desiredUtc;

  for (let i = 0; i < 5; i += 1) {
    const actual = getZonedParts(new Date(guess), timeZone);
    const actualUtc = Date.UTC(
      Number(actual.year),
      Number(actual.month) - 1,
      Number(actual.day),
      Number(actual.hour),
      Number(actual.minute),
      Number(actual.second),
      0,
    );
    const diff = desiredUtc - actualUtc;
    if (diff === 0) break;
    guess += diff;
  }

  return new Date(guess);
}

function formatTimeInZone(date, timeZone) {
  const parts = getZonedParts(date, timeZone);
  return `${parts.hour}:${parts.minute}`;
}

function convertStoredTimesToBrowser(times, storedTimezone) {
  const browserTimezone = getBrowserTimezone();
  const now = new Date();
  const storedNow = getZonedParts(now, storedTimezone);

  return normalizeDigestTimes(
    times.map((time) => {
      let candidate = zonedLocalTimeToDate(storedNow, time, storedTimezone);
      if (candidate.getTime() <= now.getTime()) {
        candidate = zonedLocalTimeToDate(addLocalDays(storedNow, 1), time, storedTimezone);
      }
      return formatTimeInZone(candidate, browserTimezone);
    }),
  );
}

function buildDigestCron() {
  const times =
    state.digestTimes.length > 0 ? state.digestTimes : ["09:00", "18:00"];
  const firstMinute = Number(times[0].slice(3, 5));
  const hoursAtSameMinute = times
    .filter((time) => Number(time.slice(3, 5)) === firstMinute)
    .map((time) => Number(time.slice(0, 2)));

  return `0 ${firstMinute} ${hoursAtSameMinute.join(",")} * * ?`;
}

function renderScheduleTimes() {
  const list = $("#schedule-times-list");
  list.innerHTML = "";

  for (const time of state.digestTimes) {
    const item = document.createElement("button");
    item.className = "time-chip";
    item.type = "button";
    item.dataset.time = time;
    item.textContent = `${time} x`;
    list.append(item);
  }

  renderSchedulePreview();
}

function renderSchedulePreview() {
  const times =
    state.digestTimes.length > 0 ? state.digestTimes : ["09:00", "18:00"];
  $("#schedule-preview").textContent = `Runs daily at ${times.join(", ")} in your browser time.`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function refreshAll() {
  const [status, settings, chats, ipasen, events, summaries, prompt] = await Promise.all([
    api("/api/status"),
    api("/api/settings"),
    api("/api/chats"),
    api("/api/sources/ipasen/accounts"),
    api("/api/events?limit=40"),
    api("/api/summaries?limit=60"),
    api("/api/prompts/summary"),
  ]);

  state.status = status;
  state.settings = settings;
  state.chats = chats.chats || [];
  state.ipasenAccounts = ipasen.accounts || [];
  state.ipasenSettings = ipasen.settings || null;
  state.ipasenHealth = ipasen.health || null;
  state.events = events.events || [];
  state.summaries = summaries.summaries || [];
  state.promptTemplate = prompt.template || null;
  state.promptVersions = prompt.versions || [];

  renderStatus();
  renderSettings();
  clearSaveDirtyStates();
  renderPromptTemplate();
  renderEvents();
  renderSummaries();
  renderChats();
  renderIpasen();
}

function sourceHealthPillClass(healthState) {
  if (healthState === "ok") return "ok";
  if (healthState === "needs_login") return "warn";
  if (healthState === "error") return "error";
  return "neutral";
}

function sourceHealthLabel(healthState) {
  if (healthState === "ok") return "Connected";
  if (healthState === "needs_login") return "Needs login / 2FA";
  if (healthState === "error") return "Error";
  return "Not configured";
}

function formatIpasenSyncCounts(lastSync) {
  if (!lastSync) return "-";
  const ignored = Number(lastSync.ignored || 0);
  const merged = Number(lastSync.merged || 0);
  const breakdown = Object.entries(lastSync.ignoredByTopic || {})
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]) || a[0].localeCompare(b[0]))
    .map(([topic, count]) => `${topic} ${count}`)
    .join(", ");
  const ignoredText = `${ignored} ${ignored === 1 ? "item" : "items"} ignored${
    breakdown ? ` (${breakdown})` : ""
  }`;
  return `${ignoredText}, ${merged} merged`;
}

function parseIgnoreTopicsInput(raw) {
  return String(raw || "")
    .split(/[\r\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function renderIpasen() {
  const health = state.ipasenHealth || state.status?.sources?.ipasen || { state: "needs_setup" };
  const pill = $("#ipasen-health-pill");
  $("#ipasen-health-label").textContent = sourceHealthLabel(health.state);
  pill.textContent = health.state;
  pill.className = `pill ${sourceHealthPillClass(health.state)}`;
  $("#ipasen-health-detail").textContent =
    health.detail || "Add an iPasen account to get started.";
  $("#ipasen-last-sync").textContent = health.lastSuccessAt
    ? relativeTime(health.lastSuccessAt)
    : "-";

  const topicsInput = $("#ipasen-ignore-topics");
  const topicsSave = $("#ipasen-ignore-topics-save");
  if (topicsInput && state.ipasenSettings && !topicsSave?.classList.contains("dirty")) {
    topicsInput.value = (state.ipasenSettings.ignoreTopics || []).join("\n");
  }

  const list = $("#ipasen-accounts-list");
  list.innerHTML = "";

  if (state.ipasenAccounts.length === 0) {
    list.innerHTML =
      '<div class="empty-state">No iPasen accounts configured yet. Add one on the right to connect.</div>';
    return;
  }

  for (const account of state.ipasenAccounts) {
    const card = document.createElement("article");
    card.className = "ipasen-account-card";
    card.dataset.accountId = account.id;

    const show2fa = account.status === "needs_login" && account.pendingTwoFactorSentTo;
    const otpHintId = `ipasen-otp-hint-${account.id}`;
    const otpInputId = `ipasen-otp-input-${account.id}`;

    const childrenHtml =
      account.children && account.children.length > 0
        ? `<div class="ipasen-children-list">
            ${account.children
              .map((child) => {
                const centresHtml = (child.centres || [])
                  .map(
                    (centre) => `
                    <div class="ipasen-centre-row ${child.enabled && centre.enabled ? "active-centre" : ""}">
                      <div class="ipasen-centre-info">
                        <div class="row-title">
                          ${escapeHtml(centre.schoolName || centre.unit || centre.enrollment)}
                          ${centre.unit ? `<span class="type-badge">${escapeHtml(centre.unit)}</span>` : ""}
                        </div>
                        <div class="row-meta">
                          ${[centre.course, centre.tutor ? `Tutor: ${centre.tutor}` : "", `Enrollment #${centre.enrollment}`]
                            .filter(Boolean)
                            .map(escapeHtml)
                            .join(" · ")}
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        aria-label="Track ${escapeHtml(child.displayName)} at ${escapeHtml(centre.schoolName || centre.enrollment)}"
                        data-ipasen-centre-toggle
                        data-account-id="${escapeHtml(account.id)}"
                        data-child-key="${escapeHtml(child.key)}"
                        data-enrollment="${escapeHtml(centre.enrollment)}"
                        ${centre.enabled ? "checked" : ""}
                        ${child.enabled ? "" : "disabled"}
                      />
                    </div>`,
                  )
                  .join("");

                return `
                  <div class="ipasen-child-card ${child.enabled ? "" : "disabled"}">
                    <div class="ipasen-child-header">
                      <div class="ipasen-child-title">
                        <input
                          type="checkbox"
                          aria-label="Track ${escapeHtml(child.fullname)}"
                          data-ipasen-child-toggle
                          data-account-id="${escapeHtml(account.id)}"
                          data-child-key="${escapeHtml(child.key)}"
                          ${child.enabled ? "checked" : ""}
                        />
                        <div>
                          <div class="row-title">${escapeHtml(child.fullname)}</div>
                          <div class="row-meta">${[
                            `${child.centres.length} centre(s)`,
                            (child.alsoTrackedBy || []).length > 0
                              ? `Also tracked through ${child.alsoTrackedBy.join(", ")}`
                              : "",
                          ]
                            .filter(Boolean)
                            .map(escapeHtml)
                            .join(" · ")}</div>
                        </div>
                      </div>
                      <div class="ipasen-display-name-group">
                        <input
                          type="text"
                          class="ipasen-display-name-input"
                          aria-label="Digest name for ${escapeHtml(child.fullname)}"
                          value="${escapeHtml(child.displayName)}"
                          data-ipasen-child-name
                          data-account-id="${escapeHtml(account.id)}"
                          data-child-key="${escapeHtml(child.key)}"
                        />
                        <button
                          type="button"
                          class="secondary-button compact-button"
                          data-ipasen-save-name
                          data-account-id="${escapeHtml(account.id)}"
                          data-child-key="${escapeHtml(child.key)}"
                        >Rename</button>
                      </div>
                    </div>
                    <div class="ipasen-centres-list">${centresHtml}</div>
                  </div>`;
              })
              .join("")}
          </div>`
        : '<div class="row-meta">Connect this account to load children and centres.</div>';

    card.innerHTML = `
      <div class="ipasen-account-header">
        <div>
          <div class="row-title">
            ${escapeHtml(account.label)}
            <span class="pill ${sourceHealthPillClass(account.status)}">${escapeHtml(account.status)}</span>
          </div>
          <div class="row-meta">
            ${escapeHtml(account.username)} · ${account.passwordSet ? "password saved (write-only)" : "password missing"}${
              account.statusDetail ? ` · ${escapeHtml(account.statusDetail)}` : ""
            }
          </div>
        </div>
        <div class="ipasen-account-actions">
          <label class="ipasen-trust-label">
            <input
              type="checkbox"
              data-ipasen-account-toggle
              data-account-id="${escapeHtml(account.id)}"
              ${account.enabled ? "checked" : ""}
            />
            Enabled
          </label>
          <button
            type="button"
            class="primary-button"
            data-ipasen-connect="${escapeHtml(account.id)}"
          >${account.status === "ok" ? "Reconnect" : "Connect"}</button>
          <button
            type="button"
            class="secondary-button"
            data-ipasen-sync="${escapeHtml(account.id)}"
            ${account.status === "ok" && account.enabled ? "" : "disabled"}
          >Sync now</button>
          <button
            type="button"
            class="secondary-button ipasen-danger-button"
            data-ipasen-delete="${escapeHtml(account.id)}"
          >Remove</button>
        </div>
      </div>

      ${
        show2fa
          ? `<form class="ipasen-2fa-box" data-ipasen-otp-form="${escapeHtml(account.id)}">
              <label for="${escapeHtml(otpInputId)}">Two-factor verification code</label>
              <p id="${escapeHtml(otpHintId)}" class="field-hint">
                Enter the verification code sent to <strong>${escapeHtml(account.pendingTwoFactorSentTo)}</strong>.
              </p>
              <div class="ipasen-2fa-row">
                <input
                  id="${escapeHtml(otpInputId)}"
                  class="ipasen-otp-input"
                  type="text"
                  name="code"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  aria-describedby="${escapeHtml(otpHintId)}"
                  enterkeyhint="done"
                  required
                />
                <label class="ipasen-trust-label">
                  <input type="checkbox" name="trustDevice" checked />
                  Trust this device
                </label>
                <button type="submit" class="primary-button">Verify code</button>
              </div>
              <p class="form-result" data-ipasen-otp-result></p>
            </form>`
          : ""
      }

      ${childrenHtml}

      <details class="ipasen-creds-details">
        <summary>Update username or password</summary>
        <form class="ipasen-creds-form" data-ipasen-creds-form="${escapeHtml(account.id)}">
          <label>
            <span>Username</span>
            <input
              type="text"
              name="username"
              value="${escapeHtml(account.username)}"
              autocomplete="username"
              spellcheck="false"
              autocorrect="off"
              autocapitalize="off"
              required
            />
          </label>
          <label>
            <span>New password (leave blank to keep)</span>
            <input
              type="password"
              name="password"
              placeholder="••••••••"
              autocomplete="current-password"
            />
          </label>
          <button type="submit" class="secondary-button">Save &amp; connect</button>
        </form>
      </details>

      <p class="form-result" data-ipasen-account-result="${escapeHtml(account.id)}"></p>
    `;
    list.append(card);
  }
}

$$("[data-summary-scope]").forEach((button) => {
  button.addEventListener("click", () => {
    state.summaryScope = button.dataset.summaryScope;
    $$("[data-summary-scope]").forEach((el) =>
      el.classList.toggle(
        "active",
        el.dataset.summaryScope === state.summaryScope,
      ),
    );
    renderSummaries();
  });
});

$$(".nav-item").forEach((button) => {
  button.addEventListener("click", () => setView(button.dataset.view));
});

window.addEventListener("hashchange", () => {
  setView(getViewFromHash(), false);
});

function getTelegramChatIdsFromForm() {
  return $("#telegram-chat-ids")
    .value.split(/\n|,/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function getPromptTemplateFromForm() {
  return {
    version: state.promptTemplate?.version || 1,
    sections: {
      instructions: $("#prompt-instructions").value,
      outputFormat: $("#prompt-output-format").value,
      perChatTemplate: $("#prompt-per-chat-template").value,
      transcriptIntro: $("#prompt-transcript-intro").value,
    },
  };
}

async function saveSettingsPatch(patch, resultSelector, successText) {
  const settings = await api("/api/settings", {
    method: "PUT",
    body: JSON.stringify(patch),
  });

  state.settings = settings;
  $(resultSelector).className = "form-result";
  $(resultSelector).textContent = successText;
  renderSettings();
  await refreshAll();
}

async function saveDigestSettings(successText) {
  await saveSettingsPatch(
    {
      summarizationEnabled: $("#summarization-enabled").checked,
      summaryLanguage: $("#summary-language").value.trim() || "Russian",
      digestCron: buildDigestCron(),
      digestTimes:
        state.digestTimes.length > 0 ? state.digestTimes : ["09:00", "18:00"],
      digestTimezone: getBrowserTimezone(),
    },
    "#digest-settings-result",
    successText,
  );
}

function wireDirtyState(selectors, saveSelector) {
  for (const selector of selectors) {
    const element = $(selector);
    if (!element) continue;
    element.addEventListener("input", () => setSaveDirty(saveSelector, true));
    element.addEventListener("change", () => setSaveDirty(saveSelector, true));
  }
}

wireDirtyState(
  ["#summarization-enabled", "#summary-language"],
  "#save-digest-button",
);
wireDirtyState(
  ["#llm-api-url", "#llm-model", "#llm-api-key", "#llm-max-tokens", "#llm-reasoning-effort"],
  "#save-llm-button",
);
wireDirtyState(["#family-profile-notes"], "#save-family-profile-button");
wireDirtyState(
  ["#whatsapp-delivery-chat"],
  "#save-whatsapp-button",
);
wireDirtyState(
  ["#telegram-bot-token", "#telegram-chat-ids"],
  "#save-telegram-button",
);
wireDirtyState(
  [
    "#prompt-instructions",
    "#prompt-output-format",
    "#prompt-per-chat-template",
    "#prompt-transcript-intro",
  ],
  "#save-prompt-button",
);
wireDirtyState(["#ipasen-ignore-topics"], "#ipasen-ignore-topics-save");

async function saveToggleSetting(
  inputSelector,
  settingKey,
  resultSelector,
  enabledText,
  disabledText,
) {
  const input = $(inputSelector);
  const previousValue = Boolean(state.settings?.[settingKey]);
  const nextValue = input.checked;

  input.disabled = true;
  try {
    const settings = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ [settingKey]: nextValue }),
    });

    state.settings = settings;
    $(resultSelector).className = "form-result";
    $(resultSelector).textContent = nextValue ? enabledText : disabledText;
    renderSettings();
  } catch (err) {
    input.checked = previousValue;
    $(resultSelector).className = "form-result error-text";
    $(resultSelector).textContent =
      err instanceof Error ? err.message : String(err);
  } finally {
    input.disabled = false;
  }
}

$("#family-members-list").addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
  if (!state.familyProfile) return;
  const mIdx = Number(target.dataset.memberIndex);
  const member = state.familyProfile.members[mIdx];
  if (!member) return;

  if (target.dataset.fmField) {
    member[target.dataset.fmField] = target.value;
    if (target.dataset.fmField === "name" || target.dataset.fmField === "role") {
      const legend = target.closest("fieldset.family-member-card")?.querySelector("legend");
      if (legend) {
        legend.textContent = member.name ? `${member.name} (${member.role})` : `Member ${mIdx + 1}`;
      }
    }
    setSaveDirty("#save-family-profile-button", true);
    return;
  }

  if (target.dataset.fmActField) {
    const aIdx = Number(target.dataset.activityIndex);
    const activity = member.activities?.[aIdx];
    if (!activity) return;
    activity[target.dataset.fmActField] = target.value;
    setSaveDirty("#save-family-profile-button", true);
  }
});

$("#family-members-list").addEventListener("change", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) return;
  if (!state.familyProfile) return;
  const mIdx = Number(target.dataset.memberIndex);
  const member = state.familyProfile.members[mIdx];
  if (!member || !target.dataset.fmField) return;
  member[target.dataset.fmField] = target.value;
  const legend = target.closest("fieldset.family-member-card")?.querySelector("legend");
  if (legend) {
    legend.textContent = member.name ? `${member.name} (${member.role})` : `Member ${mIdx + 1}`;
  }
  setSaveDirty("#save-family-profile-button", true);
});

$("#family-members-list").addEventListener("click", (event) => {
  const button = event.target;
  if (!(button instanceof HTMLButtonElement)) return;
  if (!state.familyProfile) return;

  if (button.dataset.removeMember !== undefined) {
    const mIdx = Number(button.dataset.removeMember);
    state.familyProfile.members.splice(mIdx, 1);
    renderFamilyProfile();
    setSaveDirty("#save-family-profile-button", true);
    return;
  }

  if (button.dataset.addActivity !== undefined) {
    const mIdx = Number(button.dataset.addActivity);
    const member = state.familyProfile.members[mIdx];
    if (!member) return;
    member.activities.push({ name: "", club: "", group: "", days: "" });
    renderFamilyProfile();
    setSaveDirty("#save-family-profile-button", true);
    const newInput = $(`#fm-${mIdx}-act-${member.activities.length - 1}-name`);
    if (newInput) newInput.focus();
    return;
  }

  if ("removeActivity" in button.dataset) {
    const mIdx = Number(button.dataset.memberIndex);
    const aIdx = Number(button.dataset.activityIndex);
    const member = state.familyProfile.members[mIdx];
    if (!member) return;
    member.activities.splice(aIdx, 1);
    renderFamilyProfile();
    setSaveDirty("#save-family-profile-button", true);
  }
});

$("#add-family-member-button").addEventListener("click", () => {
  if (!state.familyProfile) state.familyProfile = { members: [], notes: "" };
  state.familyProfile.members.push({
    name: "",
    role: "child",
    age: "",
    school: "",
    className: "",
    activities: [],
  });
  renderFamilyProfile();
  setSaveDirty("#save-family-profile-button", true);
  const newInput = $(`#fm-${state.familyProfile.members.length - 1}-name`);
  if (newInput) newInput.focus();
});

$("#family-profile-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#save-family-profile-button");
  button.disabled = true;
  try {
    await saveSettingsPatch(
      { familyProfile: familyProfilePayload() },
      "#family-profile-result",
      "Family profile saved.",
    );
    setSaveDirty("#save-family-profile-button", false);
  } catch (err) {
    $("#family-profile-result").className = "form-result error-text";
    $("#family-profile-result").textContent =
      err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
  }
});

$("#save-digest-button").addEventListener("click", async () => {
  try {
    await saveDigestSettings("Digest settings saved.");
    setSaveDirty("#save-digest-button", false);
  } catch (err) {
    $("#digest-settings-result").className = "form-result error-text";
    $("#digest-settings-result").textContent =
      err instanceof Error ? err.message : String(err);
  }
});

$("#add-schedule-time-button").addEventListener("click", async () => {
  state.digestTimes = normalizeDigestTimes([
    ...state.digestTimes,
    $("#schedule-time-input").value,
  ]);
  renderScheduleTimes();
  try {
    await saveDigestSettings("Schedule updated.");
  } catch (err) {
    $("#digest-settings-result").className = "form-result error-text";
    $("#digest-settings-result").textContent =
      err instanceof Error ? err.message : String(err);
  }
});

$("#schedule-times-list").addEventListener("click", async (event) => {
  const button = event.target;
  if (!(button instanceof HTMLButtonElement)) return;
  const time = button.dataset.time;
  state.digestTimes = state.digestTimes.filter((item) => item !== time);
  renderScheduleTimes();
  try {
    await saveDigestSettings("Schedule updated.");
  } catch (err) {
    $("#digest-settings-result").className = "form-result error-text";
    $("#digest-settings-result").textContent =
      err instanceof Error ? err.message : String(err);
  }
});

$$(".model-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    if (!state.modelDraft) return;
    state.modelDraft[state.modelTab] = readModelFields();
    state.modelTab = tab.dataset.modelTarget;
    showModelFields(state.modelTab);
    $("#llm-test-result").textContent = "";
  });
});

$$(".copy-to-all").forEach((button) => {
  button.addEventListener("click", (event) => {
    event.preventDefault();
    if (!state.modelDraft) return;
    const field = button.dataset.field;
    const value = readModelFields()[field];
    for (const target of Object.keys(modelSettingKeys)) {
      state.modelDraft[target][field] = value;
    }
    setSaveDirty("#save-llm-button", true);
    const result = $("#llm-test-result");
    result.className = "form-result";
    result.textContent = "Copied to Digest, Vision and Transcription. Save to keep it.";
  });
});

$("#save-llm-button").addEventListener("click", async () => {
  try {
    await saveSettingsPatch(modelSettingsPatch(), "#llm-test-result", "Model settings saved.");
    setSaveDirty("#save-llm-button", false);
    renderSettings();
  } catch (err) {
    $("#llm-test-result").className = "form-result error-text";
    $("#llm-test-result").textContent =
      err instanceof Error ? err.message : String(err);
  }
});

$("#clear-llm-key-button").addEventListener("click", async () => {
  const button = $("#clear-llm-key-button");
  const target = state.modelTab;
  const keyName = modelSettingKeys[target].key;
  button.disabled = true;
  try {
    if (state.modelDraft?.[target]) state.modelDraft[target].key = "";
    await saveSettingsPatch(
      { [keyName]: null },
      "#llm-test-result",
      `${modelTabLabels[target]} API key cleared.`,
    );
  } catch (err) {
    $("#llm-test-result").className = "form-result error-text";
    $("#llm-test-result").textContent =
      err instanceof Error ? err.message : String(err);
    showModelFields(state.modelTab);
  }
});

$("#telegram-enabled").addEventListener("change", () => {
  saveToggleSetting(
    "#telegram-enabled",
    "telegramEnabled",
    "#telegram-test-result",
    "Telegram delivery enabled.",
    "Telegram delivery disabled.",
  );
});

$("#whatsapp-delivery-enabled").addEventListener("change", () => {
  const enabled = $("#whatsapp-delivery-enabled").checked;
  saveSettingsPatch(
    {
      whatsappDeliveryEnabled: enabled,
      whatsappDeliveryChatJid: $("#whatsapp-delivery-chat").value,
    },
    "#whatsapp-test-result",
    enabled ? "WhatsApp delivery enabled." : "WhatsApp delivery disabled.",
  ).catch((err) => {
    $("#whatsapp-delivery-enabled").checked = Boolean(
      state.settings?.whatsappDeliveryEnabled,
    );
    $("#whatsapp-test-result").className = "form-result error-text";
    $("#whatsapp-test-result").textContent =
      err instanceof Error ? err.message : String(err);
  });
});

$("#save-whatsapp-button").addEventListener("click", async () => {
  try {
    await saveSettingsPatch(
      {
        whatsappDeliveryEnabled: $("#whatsapp-delivery-enabled").checked,
        whatsappDeliveryChatJid: $("#whatsapp-delivery-chat").value,
      },
      "#whatsapp-test-result",
      "WhatsApp delivery settings saved.",
    );
    setSaveDirty("#save-whatsapp-button", false);
  } catch (err) {
    $("#whatsapp-test-result").className = "form-result error-text";
    $("#whatsapp-test-result").textContent =
      err instanceof Error ? err.message : String(err);
  }
});

$("#save-telegram-button").addEventListener("click", async () => {
  try {
    await saveSettingsPatch(
      {
        telegramEnabled: $("#telegram-enabled").checked,
        telegramBotToken: $("#telegram-bot-token").value,
        telegramChatIds: getTelegramChatIdsFromForm(),
      },
      "#telegram-test-result",
      "Telegram settings saved.",
    );
    setSaveDirty("#save-telegram-button", false);
  } catch (err) {
    $("#telegram-test-result").className = "form-result error-text";
    $("#telegram-test-result").textContent =
      err instanceof Error ? err.message : String(err);
  }
});

$("#clear-telegram-token-button").addEventListener("click", async () => {
  const button = $("#clear-telegram-token-button");
  button.disabled = true;
  try {
    await saveSettingsPatch(
      { telegramBotToken: null },
      "#telegram-test-result",
      "Telegram bot token cleared.",
    );
  } catch (err) {
    $("#telegram-test-result").className = "form-result error-text";
    $("#telegram-test-result").textContent =
      err instanceof Error ? err.message : String(err);
    renderSettings();
  }
});

$("#test-llm-button").addEventListener("click", async () => {
  const button = $("#test-llm-button");
  const result = $("#llm-test-result");
  button.disabled = true;
  result.className = "form-result";
  result.textContent = "Testing...";

  try {
    const target = state.modelTab;
    const fields = readModelFields();
    const response = await api("/api/settings/test-llm", {
      method: "POST",
      body: JSON.stringify({
        target,
        llmApiUrl: fields.url,
        llmModel: fields.model,
        llmApiKey: fields.key,
        maxTokens: fields.maxTokens ? Number(fields.maxTokens) : undefined,
        reasoningEffort: fields.reasoningEffort,
      }),
    });
    result.textContent = `${modelTabLabels[target]}: connected in ${response.latencyMs} ms. Reply: ${response.text}`;
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
    await refreshAll();
  }
});

$("#test-telegram-button").addEventListener("click", async () => {
  const button = $("#test-telegram-button");
  const result = $("#telegram-test-result");
  button.disabled = true;
  result.className = "form-result";
  result.textContent = "Testing...";

  try {
    const response = await api("/api/settings/test-telegram", {
      method: "POST",
      body: JSON.stringify({
        telegramBotToken: $("#telegram-bot-token").value,
        telegramChatIds: getTelegramChatIdsFromForm(),
      }),
    });
    result.textContent = `Sent test message to ${response.recipients} recipient(s).`;
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
    await refreshAll();
  }
});

$("#test-whatsapp-button").addEventListener("click", async () => {
  const button = $("#test-whatsapp-button");
  const result = $("#whatsapp-test-result");
  button.disabled = true;
  result.className = "form-result";
  result.textContent = "Testing...";

  try {
    const response = await api("/api/settings/test-whatsapp", {
      method: "POST",
      body: JSON.stringify({
        jid: $("#whatsapp-delivery-chat").value,
      }),
    });
    result.textContent = `Sent test message to ${response.jid}.`;
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
    await refreshAll();
  }
});

$("#save-prompt-button").addEventListener("click", async () => {
  const button = $("#save-prompt-button");
  const result = $("#prompt-result");
  button.disabled = true;
  result.className = "form-result";
  result.textContent = "Saving...";

  try {
    const response = await api("/api/prompts/summary", {
      method: "PUT",
      body: JSON.stringify(getPromptTemplateFromForm()),
    });
    state.promptTemplate = response.template;
    state.promptVersions = response.versions || [];
    renderPromptTemplate();
    setSaveDirty("#save-prompt-button", false);
    result.textContent = "Prompt saved.";
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
  }
});

$("#reset-prompt-button").addEventListener("click", async () => {
  const button = $("#reset-prompt-button");
  const result = $("#prompt-result");
  button.disabled = true;
  result.className = "form-result";
  result.textContent = "Resetting...";

  try {
    const response = await api("/api/prompts/summary/reset", { method: "POST" });
    state.promptTemplate = response.template;
    state.promptVersions = response.versions || [];
    renderPromptTemplate();
    setSaveDirty("#save-prompt-button", false);
    result.textContent = "Prompt reset to defaults.";
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
  }
});

$("#prompt-version-select").addEventListener("change", async () => {
  const result = $("#prompt-result");
  result.className = "form-result";
  result.textContent = "Loading version...";

  try {
    const version = $("#prompt-version-select").value;
    const response = await api(`/api/prompts/summary?version=${encodeURIComponent(version)}`);
    state.promptTemplate = response.template;
    state.promptVersions = response.versions || [];
    renderPromptTemplate();
    setSaveDirty("#save-prompt-button", false);
    result.textContent = `Loaded prompt version ${version}.`;
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
  }
});

$("#prune-prompts-button").addEventListener("click", async () => {
  const button = $("#prune-prompts-button");
  const result = $("#prompt-result");
  button.disabled = true;
  result.className = "form-result";
  result.textContent = "Deleting old prompt versions...";

  try {
    const response = await api("/api/prompts/summary/prune", { method: "POST" });
    state.promptTemplate = response.template || state.promptTemplate;
    state.promptVersions = response.versions || [];
    renderPromptTemplate();
    result.textContent = `Deleted ${response.deleted || 0} old prompt version(s).`;
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
  }
});

$("#trigger-digest-button").addEventListener("click", async () => {
  try {
    const result = await api("/jobs/whatsapp-summary", { method: "POST" });
    $("#digest-output").textContent = JSON.stringify(result, null, 2);
    await refreshAll();
  } catch (err) {
    $("#digest-output").textContent =
      err instanceof Error ? err.message : String(err);
    await refreshAll();
  }
});

$("#mark-unprocessed-button").addEventListener("click", async () => {
  const button = $("#mark-unprocessed-button");
  button.disabled = true;
  try {
    const result = await api("/api/messages/mark-unprocessed", { method: "POST" });
    $("#digest-output").textContent = JSON.stringify(result, null, 2);
    await refreshAll();
  } catch (err) {
    $("#digest-output").textContent =
      err instanceof Error ? err.message : String(err);
    await refreshAll();
  } finally {
    button.disabled = false;
  }
});

$("#chat-filter").addEventListener("input", renderChats);

$$("[data-chat-scope]").forEach((button) => {
  button.addEventListener("click", () => {
    state.chatScope = button.dataset.chatScope;
    $$("[data-chat-scope]").forEach((el) =>
      el.classList.toggle("active", el.dataset.chatScope === state.chatScope),
    );
    renderChats();
  });
});

$("#chats-list").addEventListener("change", async (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  const jid = input.dataset.jid;
  if (!jid) return;

  await api(`/api/chats/${encodeURIComponent(jid)}/subscription`, {
    method: "PUT",
    body: JSON.stringify({ subscribed: input.checked }),
  });
  await refreshAll();
});

$("#chats-list").addEventListener("click", async (event) => {
  const button = event.target;
  if (!(button instanceof HTMLButtonElement)) return;
  const jid = button.dataset.backfillJid;
  if (!jid) return;

  button.disabled = true;
  button.textContent = "Asked";
  try {
    const result = await api(`/api/chats/${encodeURIComponent(jid)}/backfill`, {
      method: "POST",
      body: JSON.stringify({ count: 50 }),
    });
    $("#digest-output").textContent = JSON.stringify(result, null, 2);
    await refreshAll();
  } catch (err) {
    button.textContent = "Failed";
    $("#digest-output").textContent = err instanceof Error ? err.message : String(err);
    await refreshAll();
  } finally {
    button.disabled = false;
  }
});

$("#ipasen-ignore-topics-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#ipasen-ignore-topics-save");
  const result = $("#ipasen-ignore-topics-result");
  const ignoreTopics = parseIgnoreTopicsInput($("#ipasen-ignore-topics").value);

  button.disabled = true;
  result.className = "form-result";
  result.textContent = "Saving...";

  try {
    const saved = await api("/api/sources/ipasen/settings", {
      method: "PUT",
      body: JSON.stringify({ ignoreTopics }),
    });
    state.ipasenSettings = saved;
    setSaveDirty("#ipasen-ignore-topics-save", false);
    $("#ipasen-ignore-topics").value = (saved.ignoreTopics || []).join("\n");
    result.textContent =
      saved.ignoreTopics.length > 0
        ? `Saved ${saved.ignoreTopics.length} ignore topic(s).`
        : "Saved (no topics ignored).";
    await refreshAll();
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
  }
});

$("#ipasen-add-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#ipasen-add-submit");
  const result = $("#ipasen-add-result");
  const label = $("#ipasen-new-label").value.trim();
  const username = $("#ipasen-new-username").value.trim();
  const password = $("#ipasen-new-password").value;

  button.disabled = true;
  result.className = "form-result";
  result.textContent = "Saving and connecting...";

  try {
    const saved = await api("/api/sources/ipasen/accounts", {
      method: "POST",
      body: JSON.stringify({ label, username, password, enabled: true }),
    });
    const connect = await api(
      `/api/sources/ipasen/accounts/${encodeURIComponent(saved.account.id)}/connect`,
      { method: "POST", body: JSON.stringify({}) },
    );
    $("#ipasen-new-label").value = "";
    $("#ipasen-new-username").value = "";
    $("#ipasen-new-password").value = "";
    if (connect.twoFactorRequired) {
      result.textContent = `2FA code required (sent to ${connect.sentTo || "your device"}). Enter the code on the left.`;
    } else {
      result.textContent = `Connected. Found ${connect.account?.children?.length || 0} child(ren).`;
    }
    await refreshAll();
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
    await refreshAll().catch(() => {});
  } finally {
    button.disabled = false;
  }
});

function buildAccountChildrenPatch(accountId, mutate) {
  const account = state.ipasenAccounts.find((a) => a.id === accountId);
  if (!account) return null;
  const children = account.children.map((child) => ({
    key: child.key,
    displayName: child.displayName,
    enabled: child.enabled,
    centres: child.centres.map((centre) => ({
      enrollment: centre.enrollment,
      enabled: centre.enabled,
    })),
  }));
  mutate(children);
  return children;
}

$("#ipasen-accounts-list").addEventListener("change", async (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  const accountId = target.dataset.accountId;
  if (!accountId) return;

  try {
    if ("ipasenAccountToggle" in target.dataset) {
      await api(`/api/sources/ipasen/accounts/${encodeURIComponent(accountId)}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: target.checked }),
      });
      await refreshAll();
      return;
    }

    if ("ipasenChildToggle" in target.dataset) {
      const childKey = target.dataset.childKey;
      const children = buildAccountChildrenPatch(accountId, (list) => {
        const child = list.find((c) => c.key === childKey);
        if (child) child.enabled = target.checked;
      });
      if (!children) return;
      await api(`/api/sources/ipasen/accounts/${encodeURIComponent(accountId)}`, {
        method: "PUT",
        body: JSON.stringify({ children }),
      });
      await refreshAll();
      return;
    }

    if ("ipasenCentreToggle" in target.dataset) {
      const childKey = target.dataset.childKey;
      const enrollment = target.dataset.enrollment;
      const children = buildAccountChildrenPatch(accountId, (list) => {
        const child = list.find((c) => c.key === childKey);
        const centre = child?.centres.find((c) => c.enrollment === enrollment);
        if (centre) centre.enabled = target.checked;
      });
      if (!children) return;
      await api(`/api/sources/ipasen/accounts/${encodeURIComponent(accountId)}`, {
        method: "PUT",
        body: JSON.stringify({ children }),
      });
      await refreshAll();
    }
  } catch (err) {
    const out = document.querySelector(`[data-ipasen-account-result="${CSS.escape(accountId)}"]`);
    if (out) {
      out.className = "form-result error-text";
      out.textContent = err instanceof Error ? err.message : String(err);
    }
    await refreshAll().catch(() => {});
  }
});

$("#ipasen-accounts-list").addEventListener("click", async (event) => {
  const button = event.target;
  if (!(button instanceof HTMLButtonElement)) return;

  if (button.dataset.ipasenConnect) {
    const accountId = button.dataset.ipasenConnect;
    const out = document.querySelector(`[data-ipasen-account-result="${CSS.escape(accountId)}"]`);
    button.disabled = true;
    if (out) {
      out.className = "form-result";
      out.textContent = "Connecting...";
    }
    try {
      const res = await api(
        `/api/sources/ipasen/accounts/${encodeURIComponent(accountId)}/connect`,
        { method: "POST", body: JSON.stringify({}) },
      );
      await refreshAll();
      const refreshedOut = document.querySelector(
        `[data-ipasen-account-result="${CSS.escape(accountId)}"]`,
      );
      if (refreshedOut) {
        refreshedOut.className = "form-result";
        refreshedOut.textContent = res.twoFactorRequired
          ? `2FA code sent to ${res.sentTo || "your device"}.`
          : `Connected. Found ${res.account?.children?.length || 0} child(ren).`;
      }
    } catch (err) {
      if (out) {
        out.className = "form-result error-text";
        out.textContent = err instanceof Error ? err.message : String(err);
      }
      await refreshAll().catch(() => {});
    } finally {
      button.disabled = false;
    }
    return;
  }

  if (button.dataset.ipasenSync) {
    const accountId = button.dataset.ipasenSync;
    const out = document.querySelector(`[data-ipasen-account-result="${CSS.escape(accountId)}"]`);
    button.disabled = true;
    if (out) {
      out.className = "form-result";
      out.textContent = "Syncing...";
    }
    try {
      const res = await api(
        `/api/sources/ipasen/accounts/${encodeURIComponent(accountId)}/sync`,
        { method: "POST", body: JSON.stringify({}) },
      );
      await refreshAll();
      const refreshedOut = document.querySelector(
        `[data-ipasen-account-result="${CSS.escape(accountId)}"]`,
      );
      if (refreshedOut) {
        refreshedOut.className = "form-result";
        refreshedOut.textContent = `Synced: ${res.collected || 0} new item(s), ${formatIpasenSyncCounts(res)}.`;
      }
    } catch (err) {
      if (out) {
        out.className = "form-result error-text";
        out.textContent = err instanceof Error ? err.message : String(err);
      }
    } finally {
      button.disabled = false;
    }
    return;
  }

  if (button.dataset.ipasenDelete) {
    const accountId = button.dataset.ipasenDelete;
    button.disabled = true;
    try {
      await api(`/api/sources/ipasen/accounts/${encodeURIComponent(accountId)}`, {
        method: "DELETE",
      });
      await refreshAll();
    } finally {
      button.disabled = false;
    }
    return;
  }

  if ("ipasenSaveName" in button.dataset) {
    const accountId = button.dataset.accountId;
    const childKey = button.dataset.childKey;
    const input = document.querySelector(
      `input[data-ipasen-child-name][data-account-id="${CSS.escape(accountId)}"][data-child-key="${CSS.escape(childKey)}"]`,
    );
    if (!input) return;
    const displayName = input.value.trim();
    if (!displayName) return;

    const children = buildAccountChildrenPatch(accountId, (list) => {
      const child = list.find((c) => c.key === childKey);
      if (child) child.displayName = displayName;
    });
    if (!children) return;
    button.disabled = true;
    try {
      await api(`/api/sources/ipasen/accounts/${encodeURIComponent(accountId)}`, {
        method: "PUT",
        body: JSON.stringify({ children }),
      });
      await refreshAll();
    } finally {
      button.disabled = false;
    }
  }
});

$("#ipasen-accounts-list").addEventListener("submit", async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;

  if (form.dataset.ipasenOtpForm) {
    event.preventDefault();
    const accountId = form.dataset.ipasenOtpForm;
    const code = form.querySelector('input[name="code"]').value.trim();
    const trustDevice = form.querySelector('input[name="trustDevice"]').checked;
    const result = form.querySelector("[data-ipasen-otp-result]");
    const submitBtn = form.querySelector('button[type="submit"]');

    submitBtn.disabled = true;
    result.className = "form-result";
    result.textContent = "Verifying...";

    try {
      await api(`/api/sources/ipasen/accounts/${encodeURIComponent(accountId)}/verify-2fa`, {
        method: "POST",
        body: JSON.stringify({ code, trustDevice }),
      });
      await refreshAll();
    } catch (err) {
      result.className = "form-result error-text";
      result.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      submitBtn.disabled = false;
    }
    return;
  }

  if (form.dataset.ipasenCredsForm) {
    event.preventDefault();
    const accountId = form.dataset.ipasenCredsForm;
    const username = form.querySelector('input[name="username"]').value.trim();
    const password = form.querySelector('input[name="password"]').value;
    const out = document.querySelector(`[data-ipasen-account-result="${CSS.escape(accountId)}"]`);
    const submitBtn = form.querySelector('button[type="submit"]');

    submitBtn.disabled = true;
    if (out) {
      out.className = "form-result";
      out.textContent = "Updating credentials...";
    }

    try {
      await api(`/api/sources/ipasen/accounts/${encodeURIComponent(accountId)}/connect`, {
        method: "POST",
        body: JSON.stringify({ username, ...(password ? { password } : {}) }),
      });
      await refreshAll();
    } catch (err) {
      if (out) {
        out.className = "form-result error-text";
        out.textContent = err instanceof Error ? err.message : String(err);
      }
      await refreshAll().catch(() => {});
    } finally {
      submitBtn.disabled = false;
    }
  }
});

$("#auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#auth-submit");
  const result = $("#auth-result");
  const password = $("#auth-password").value;
  const endpoint = state.auth.configured ? "/api/auth/login" : "/api/auth/setup";

  button.disabled = true;
  result.className = "form-result";
  result.textContent = state.auth.configured ? "Signing in..." : "Saving...";

  try {
    await authApi(endpoint, {
      method: "POST",
      body: JSON.stringify({ password }),
    });
    state.auth.configured = true;
    setAppAuthenticated(true);
    setView(getViewFromHash(), false);
    await refreshAll();
  } catch (err) {
    result.className = "form-result error-text";
    result.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
  }
});

$("#logout-button").addEventListener("click", async () => {
  await authApi("/api/auth/logout", { method: "POST" });
  state.auth.configured = true;
  showAuthScreen();
});

async function boot() {
  setView(getViewFromHash(), false);
  if (!(await initAuth())) return;
  await refreshAll();
}

boot().catch((err) => {
  $("#events-list").innerHTML =
    `<div class="empty-state">${escapeHtml(err.message)}</div>`;
});

setInterval(() => {
  if (!state.auth.authenticated) return;
  if (state.view === "monitor" || state.view === "whatsapp") {
    refreshAll().catch(() => {});
  }
}, 5000);
