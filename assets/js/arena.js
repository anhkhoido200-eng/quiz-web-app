/* arena.js - Competitive Arena Engine (Student + Host Console) */
(function () {
    'use strict';

    function esc(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function validSessionToken(value) {
        const token = String(value ?? '').trim();
        return token.length >= 16 && token.length <= 256 && /^[A-Za-z0-9._~:-]+$/.test(token) ? token : '';
    }

    function isSafeImageUrl(url) {
        const raw = String(url || '').trim();
        if (!raw) return false;
        return /^https?:\/\//i.test(raw) || /^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i.test(raw) || /^(\/|\.\/)?[a-zA-Z0-9_\-./]+$/.test(raw);
    }

    function renderMathSafe(container) {
        if (!container || typeof window.renderMathInElement !== 'function') return;
        try {
            window.renderMathInElement(container, {
                delimiters: [
                    { left: '$$', right: '$$', display: true },
                    { left: '$', right: '$', display: false },
                    { left: '\\(', right: '\\)', display: false },
                    { left: '\\[', right: '\\]', display: true }
                ],
                throwOnError: false
            });
        } catch (e) { /* ignore KaTeX render errors */ }
    }

    function fmtMs(ms) {
        const totalSec = Math.max(0, Math.round(Number(ms || 0) / 1000));
        const m = Math.floor(totalSec / 60);
        const s = totalSec % 60;
        return m > 0 ? `${m}p ${String(s).padStart(2, '0')}s` : `${s}s`;
    }

    function fmtClock(sec) {
        const safe = Math.max(0, Math.ceil(Number(sec || 0)));
        const m = Math.floor(safe / 60);
        const s = safe % 60;
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }

    function getClient() {
        return window.dbService?.client || null;
    }

    function isMissingSchemaError(err) {
        const msg = String(err?.message || err || '');
        return /match_rooms|PGRST205|42P01|does not exist|schema cache/i.test(msg);
    }

    const MAX_PENDING_RETRIES = 3;

    function isTerminalSubmitError(err) {
        const code = String(err?.code || '');
        const msg = String(err?.message || err || '');
        if (/^(P0001|22P02|23503|23505|23514|42883|PGRST)/i.test(code)) return true;
        return /SESSION_REPLACED|MATCH_TIME_UP|Không tìm thấy phiên thi|Câu hỏi không thuộc phiên thi này|Không tìm thấy câu hỏi|invalid input syntax|violates/i.test(msg);
    }

    function isMissingFunctionSignature(err) {
        const msg = String(err?.message || err || '');
        return /PGRST202|42883|function .* does not exist|signature/i.test(`${err?.code || ''} ${msg}`);
    }

    async function rpcWithAdminFallback(client, fn, params, fallbackParams) {
        const first = await client.rpc(fn, params);
        if (first?.error && isMissingFunctionSignature(first.error)) {
            return client.rpc(fn, fallbackParams || Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'p_admin_token')));
        }
        return first;
    }

    function getOrCreateClientId() {
        try {
            let cid = localStorage.getItem('arena_client_id');
            if (!cid) {
                cid = (typeof crypto !== 'undefined' && crypto.randomUUID)
                    ? crypto.randomUUID()
                    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
                localStorage.setItem('arena_client_id', cid);
            }
            return cid;
        } catch (e) {
            return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        }
    }

    /* =========================================================================
       1. STUDENT ARENA CLIENT
       ========================================================================= */
    const ArenaClient = {
        room: null,
        attempt: null,
        questions: [],
        sessionToken: '',
        clockOffsetMs: 0,
        _clockSynced: false,
        currentIndex: 0,
        submissionSeq: 0,
        tickTimer: null,
        pollTimer: null,
        realtimeChannel: null,
        lastViolationAt: 0,
        antiCheatBound: false,
        pendingQueueKey: '',
        pendingFinishKey: '',
        isFlushingQueue: false,
        isSubmitting: false,
        _onOnline: null,

        async syncClock() {
            const client = getClient();
            if (!client) return;
            try {
                const t0 = Date.now();
                const { data, error } = await client.rpc('arena_get_server_time');
                if (!error && data) {
                    const t1 = Date.now();
                    const rtt = (t1 - t0) / 2;
                    this.clockOffsetMs = new Date(data).getTime() + rtt - t1;
                    this._clockSynced = true;
                }
            } catch (e) { /* keep existing offset */ }
        },

        serverNowMs() {
            return Date.now() + (this.clockOffsetMs || 0);
        },

        openJoinModal(prefillCode = '') {
            if (!document.getElementById('arena-lockdown-style')) {
                const style = document.createElement('style');
                style.id = 'arena-lockdown-style';
                style.textContent = `
                    @media print { #arena-modal { display: none !important; } }
                    #arena-exam-view, #arena-exam-view * { -webkit-touch-callout: none; }
                    #arena-exam-view input, #arena-exam-view textarea { -webkit-user-select: text; user-select: text; }
                `;
                document.head.appendChild(style);
            }
            let modal = document.getElementById('arena-modal');
            if (!modal) {
                modal = document.createElement('div');
                modal.id = 'arena-modal';
                modal.className = 'fixed inset-0 z-50 hidden items-center justify-center bg-slate-950/85 backdrop-blur-sm p-3 sm:p-5';
                modal.innerHTML = `
                    <div id="arena-modal-card" class="relative w-full max-w-3xl max-h-[92vh] overflow-y-auto rounded-2xl bg-slate-900 border border-slate-700/80 shadow-2xl p-4 sm:p-6 text-slate-100 space-y-4">
                        <div class="flex items-center justify-between gap-3 border-b border-slate-800 pb-3">
                            <div class="flex items-center gap-2.5">
                                <span class="w-9 h-9 rounded-xl bg-amber-500/15 text-amber-400 border border-amber-500/30 flex items-center justify-center">
                                    <i class="fa-solid fa-trophy"></i>
                                </span>
                                <div>
                                    <h2 class="text-base sm:text-lg font-extrabold text-white">Phòng Thi Đấu Trực Tuyến</h2>
                                    <p class="text-[11px] text-slate-400">Đồng bộ máy chủ • Chống gian lận • Xếp hạng công bằng</p>
                                </div>
                            </div>
                            <button type="button" id="arena-close-btn" class="w-9 h-9 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 flex items-center justify-center cursor-pointer">
                                <i class="fa-solid fa-xmark"></i>
                            </button>
                        </div>
                        <div id="arena-stage"></div>
                        <div id="arena-privacy-shield" class="hidden fixed inset-0 z-[70] bg-slate-950/98 backdrop-blur-2xl flex-col items-center justify-center p-6 text-center space-y-4">
                            <div class="w-16 h-16 rounded-2xl bg-rose-500/15 border border-rose-500/40 text-rose-400 flex items-center justify-center text-2xl">
                                <i class="fa-solid fa-lock"></i>
                            </div>
                            <div class="space-y-1.5 max-w-md">
                                <h3 class="text-lg font-extrabold text-white">Màn hình thi đấu đã bị khóa</h3>
                                <p id="arena-shield-msg" class="text-xs sm:text-sm text-slate-300">Phát hiện rời cửa sổ hoặc thao tác bị hạn chế. Nội dung đề thi được che tạm thời để bảo mật.</p>
                            </div>
                            <button type="button" id="arena-shield-resume" class="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-xs sm:text-sm cursor-pointer">
                                <i class="fa-solid fa-shield-halved mr-1.5"></i> Quay lại làm bài
                            </button>
                        </div>
                    </div>
                `;
                document.body.appendChild(modal);
                modal.addEventListener('click', (e) => {
                    if (e.target.closest('#arena-close-btn')) this.closeModal();
                    if (e.target.closest('#arena-shield-resume')) this.tryResumeFromShield();
                });
            }
            modal.classList.remove('hidden');
            modal.classList.add('flex');
            this.updateLockdownUI(false);
            this.renderJoinForm(prefillCode);
        },

        updateLockdownUI(locked) {
            const closeBtn = document.getElementById('arena-close-btn');
            if (closeBtn) {
                closeBtn.classList.toggle('hidden', Boolean(locked));
            }
            if (!locked) {
                this.hidePrivacyShield();
            }
        },

        showPrivacyShield(message, autoUnlockMs = 0) {
            const shield = document.getElementById('arena-privacy-shield');
            const msgEl = document.getElementById('arena-shield-msg');
            if (!shield) return;
            if (msgEl && message) msgEl.textContent = message;
            shield.classList.remove('hidden');
            shield.classList.add('flex');
            clearTimeout(this._shieldTimer);
            if (autoUnlockMs > 0) {
                this._shieldTimer = setTimeout(() => {
                    if (!document.hidden && (!this.room?.require_fullscreen || !document.documentElement.requestFullscreen || document.fullscreenElement)) {
                        this.hidePrivacyShield();
                    }
                }, autoUnlockMs);
            }
        },

        hidePrivacyShield() {
            clearTimeout(this._shieldTimer);
            const shield = document.getElementById('arena-privacy-shield');
            if (shield) {
                shield.classList.add('hidden');
                shield.classList.remove('flex');
            }
        },

        tryResumeFromShield() {
            if (this.room?.require_fullscreen && document.documentElement.requestFullscreen && !document.fullscreenElement) {
                document.documentElement.requestFullscreen().then(() => {
                    this.hidePrivacyShield();
                    document.getElementById('arena-fs-prompt')?.classList.add('hidden');
                }).catch(() => {});
                return;
            }
            if (!document.hidden) {
                this.hidePrivacyShield();
            }
        },

        closeModal() {
            const inActiveExam = this.attempt &&
                this.attempt.status === 'IN_PROGRESS' &&
                this.room?.status === 'IN_PROGRESS' &&
                document.getElementById('arena-exam-view');
            if (inActiveExam) {
                this.unbindAntiCheat();
                const ok = window.confirm('Bạn đang trong giờ làm bài. Bạn có chắc muốn đóng cửa sổ thi đấu? Đồng hồ máy chủ vẫn tiếp tục chạy.');
                if (!ok) {
                    this.bindAntiCheat();
                    return;
                }
            }
            if (document.fullscreenElement && document.exitFullscreen) {
                document.exitFullscreen().catch(() => {});
            }
            const modal = document.getElementById('arena-modal');
            if (modal) {
                modal.classList.add('hidden');
                modal.classList.remove('flex');
            }
            this.cleanupTimers();
            this.unbindAntiCheat();
            this.room = null;
            this.attempt = null;
            this.questions = [];
            this.submissionSeq = 0;
            this.isSubmitting = false;
        },

        cleanupTimers() {
            clearInterval(this.tickTimer);
            this.tickTimer = null;
            clearInterval(this.pollTimer);
            this.pollTimer = null;
            this._lastAnimatedQuestionIndex = undefined;
            document.getElementById('arena-match-timer')?.classList.remove('timer-critical-pulse');
            document.getElementById('arena-q-timer')?.classList.remove('timer-critical-pulse');
            if (this._onOnline) {
                window.removeEventListener('online', this._onOnline);
                this._onOnline = null;
            }
            if (this.realtimeChannel && getClient()?.removeChannel) {
                try { getClient().removeChannel(this.realtimeChannel); } catch (e) {}
                this.realtimeChannel = null;
            }
        },

        renderJoinForm(prefillCode = '') {
            const stage = document.getElementById('arena-stage');
            if (!stage) return;
            const normalizeRoster = typeof window.normalizeRosterConfig === 'function' ? window.normalizeRosterConfig : (raw) => raw || { devicePins: {} };
            let rosterConfig = {};
            const cachedRosterRaw = localStorage.getItem('quiz_roster_config') || '';
            try { rosterConfig = normalizeRoster(JSON.parse(cachedRosterRaw || '{}')); } catch (e) { rosterConfig = normalizeRoster({}); }
            const machineCode = String(localStorage.getItem('quiz_device_machine_code') || '').trim().toUpperCase();
            const normalizedMachineCode = typeof window.extractDeviceCode === 'function' ? (window.extractDeviceCode(machineCode) || machineCode) : machineCode;
            const pinnedName = normalizedMachineCode ? String(rosterConfig.devicePins?.[normalizedMachineCode] || '').trim() : '';
            const rawSavedName = localStorage.getItem('quiz_player_name') || localStorage.getItem('quiz_user_name') || document.getElementById('player-name-input')?.value?.trim() || '';
            const savedNameValid = pinnedName ? { valid: true, normalized: pinnedName } : (typeof window.validateStudentName === 'function'
                ? window.validateStudentName(rawSavedName)
                : { valid: Boolean(rawSavedName), normalized: rawSavedName });
            const savedName = savedNameValid.valid ? savedNameValid.normalized : '';
            stage.innerHTML = `
                <form id="arena-join-form" class="space-y-4">
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label class="block space-y-1.5">
                            <span class="text-xs font-bold text-slate-300">Họ và tên thí sinh</span>
                            <input id="arena-player-name" type="text" required maxlength="40" value="${esc(savedName)}" placeholder="Ví dụ: Nguyễn Văn An - 11A1"${pinnedName ? ' readonly' : ''}
                                class="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border ${pinnedName ? 'border-emerald-500/70 ring-1 ring-emerald-500/20' : 'border-slate-700'} text-white text-base sm:text-sm outline-none focus:border-amber-400">
                            ${pinnedName ? '<span class="text-[11px] text-emerald-300">Tên đã được giáo viên xác nhận (không thể tự đổi)</span>' : ''}
                        </label>
                        <label class="block space-y-1.5">
                            <span class="text-xs font-bold text-slate-300">Mã phòng thi đấu (6 ký tự)</span>
                            <input id="arena-room-code" type="text" required maxlength="8" value="${esc(prefillCode)}" placeholder="VD: A1B2C3"
                                class="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-amber-300 font-mono font-extrabold uppercase tracking-widest text-base sm:text-sm outline-none focus:border-amber-400">
                        </label>
                    </div>
                    <div id="arena-join-error" class="hidden p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-xs font-semibold"></div>
                    <div class="p-3.5 rounded-xl bg-slate-950/70 border border-slate-800 text-xs text-slate-400 space-y-1">
                        <p class="font-bold text-slate-200"><i class="fa-solid fa-shield-halved text-amber-400 mr-1.5"></i> Quy tắc phòng thi công bằng:</p>
                        <p>• Câu hỏi và đáp án A, B, C, D được xáo trộn riêng cho từng thí sinh.</p>
                        <p>• Hệ thống ghi nhận chuyển tab, rời cửa sổ, thoát toàn màn hình và tự động nộp bài khi vượt ngưỡng.</p>
                        <p>• Điểm xếp hạng dựa trên số câu đúng và tốc độ phản hồi theo đồng hồ máy chủ.</p>
                    </div>
                    <button id="arena-join-submit" type="submit" class="w-full py-3 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:brightness-110 text-slate-950 font-extrabold text-sm cursor-pointer">
                        <i class="fa-solid fa-right-to-bracket mr-1.5"></i> Tham Gia Phòng Thi Đấu
                    </button>
                </form>
            `;
            document.getElementById('arena-join-form')?.addEventListener('submit', (e) => {
                e.preventDefault();
                this.joinRoom(
                    document.getElementById('arena-room-code')?.value?.trim(),
                    document.getElementById('arena-player-name')?.value?.trim()
                );
            });
            if ((!cachedRosterRaw || !machineCode) && typeof window.dbService?.fetchRosterConfig === 'function') {
                window.dbService.fetchRosterConfig().then((config) => {
                    try { localStorage.setItem('quiz_roster_config', JSON.stringify(normalizeRoster(config))); } catch (e) {}
                }).catch(() => {});
            }
        },

        async joinRoom(code, playerName) {
            const errBox = document.getElementById('arena-join-error');
            const submitBtn = document.getElementById('arena-join-submit');
            const showErr = (msg) => {
                if (errBox) {
                    errBox.textContent = msg;
                    errBox.classList.remove('hidden');
                }
            };
            const client = getClient();
            if (!client) return showErr('Chưa kết nối được Supabase Cloud.');
            if (!code) return showErr('Vui lòng nhập mã phòng thi đấu.');
            let pinnedName = '';
            try {
                const roster = typeof window.normalizeRosterConfig === 'function'
                    ? window.normalizeRosterConfig(JSON.parse(localStorage.getItem('quiz_roster_config') || '{}'))
                    : { devicePins: {} };
                const rawCode = String(localStorage.getItem('quiz_device_machine_code') || '').trim();
                const deviceCode = typeof window.extractDeviceCode === 'function' ? (window.extractDeviceCode(rawCode) || rawCode.toUpperCase()) : rawCode.toUpperCase();
                pinnedName = String(roster.devicePins?.[deviceCode] || '').trim();
            } catch (e) {}
            if (pinnedName && typeof window.validateStudentName === 'function' && window.validateStudentName(pinnedName).valid) playerName = pinnedName;
            const nameCheck = typeof window.validateStudentName === 'function'
                ? window.validateStudentName(playerName)
                : { valid: Boolean(String(playerName || '').trim()), normalized: String(playerName || '').trim(), reason: 'Vui lòng nhập đầy đủ họ tên và mã phòng.' };
            if (!nameCheck.valid) return showErr(nameCheck.reason);
            playerName = nameCheck.normalized;

            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.classList.add('opacity-60');
            }
            try {
                this.cleanupTimers();
                this.unbindAntiCheat();

                localStorage.setItem('quiz_player_name', playerName);
                const normalizedName = playerName.toLowerCase().replace(/\s+/g, ' ').trim();
                const playerKey = normalizedName;
                const tokenKey = `arena_session_${code.toUpperCase()}_${playerKey}`;
                let savedToken = '';
                try { savedToken = sessionStorage.getItem(tokenKey) || ''; } catch (e) {}
                this.sessionToken = validSessionToken(savedToken) || (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
                this.sessionToken = validSessionToken(this.sessionToken);
                if (!this.sessionToken) return showErr('Không thể tạo phiên thi hợp lệ.');
                try { sessionStorage.setItem(tokenKey, this.sessionToken); } catch (e) {}

                await this.syncClock();
                this.submissionSeq = 0;
                const { data, error } = await client.rpc('arena_join_room', {
                    p_room_code: code.toUpperCase(),
                    p_player_name: playerName,
                    p_player_key: playerKey,
                    p_session_token: this.sessionToken
                });
                if (error) {
                    if (isMissingSchemaError(error)) {
                        return showErr('Hệ thống chưa chạy file supabase_arena_setup.sql trên Supabase.');
                    }
                    if (/MATCH_TIME_UP|Hết thời gian làm bài/i.test(String(error.message || ''))) {
                        return showErr('Hết thời gian làm bài.');
                    }
                    return showErr(error.message || 'Không thể tham gia phòng.');
                }

                if (data?.server_now && !this._clockSynced) {
                    this.clockOffsetMs = new Date(data.server_now).getTime() - Date.now();
                }
                this.room = data?.room || null;
                this.attempt = data?.attempt || null;
                if (
                    data?.error === 'MATCH_TIME_UP' ||
                    data?.match_time_up ||
                    (this.attempt?.status === 'SUBMITTED' && this.attempt?.finish_reason === 'TIME_UP')
                ) {
                    if (!this.room || !this.attempt) {
                        return showErr(data?.message || 'Hết thời gian làm bài.');
                    }
                    this.questions = [];
                    this.syncCurrentIndexFromAttempt();
                    this.pendingQueueKey = `arena_pending_${this.attempt.id}`;
                    this.pendingFinishKey = `arena_pending_finish_${this.attempt.id}`;
                    this.subscribeRoom();
                    this.renderLeaderboardView();
                    return;
                }
                this.questions = Array.isArray(data.questions) ? data.questions : [];
                this.syncCurrentIndexFromAttempt();
                this.pendingQueueKey = `arena_pending_${this.attempt.id}`;
                this.pendingFinishKey = `arena_pending_finish_${this.attempt.id}`;

                this.subscribeRoom();
                await this.flushPendingAnswers();
                this.syncCurrentIndexFromAttempt();
                this.routeByState();
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.classList.remove('opacity-60');
                }
            }
        },

        subscribeRoom() {
            const client = getClient();
            if (!client || !this.room?.id) return;
            this.cleanupTimers();

            if (typeof client.channel === 'function') {
                this.realtimeChannel = client
                    .channel(`arena-room-${this.room.id}`)
                    .on('postgres_changes', { event: '*', schema: 'public', table: 'match_rooms', filter: `id=eq.${this.room.id}` }, (payload) => {
                        if (payload?.new) {
                            const prevStatus = this.room?.status;
                            this.room = payload.new;
                            if (prevStatus !== this.room.status || this.room.status === 'FINISHED' || this.room.status === 'CANCELLED') {
                                this.routeByState();
                            }
                        }
                    })
                    .subscribe();
            }
            this._onOnline = () => {
                this.flushPendingAnswers();
                this.flushPendingViolations();
                this.pollRoomState();
            };
            window.addEventListener('online', this._onOnline);
            this.pollTimer = setInterval(() => this.pollRoomState(), 4000);
        },

        async pollRoomState() {
            try {
                const client = getClient();
                if (!client || !this.room?.id) return;
                await this.flushPendingAnswers();
                this.syncCurrentIndexFromAttempt();
                const { data, error } = await client.rpc('arena_get_room_state', {
                    p_room_id: this.room.id,
                    p_attempt_id: this.attempt?.id || null,
                    p_session_token: this.sessionToken || null
                });
                if (error || !data) return;

                if (data.session_replaced) {
                    this.renderSessionReplaced();
                    return;
                }
                const prevStatus = this.room.status;
                if (data.room) this.room = data.room;

                let hasPending = false;
                if (data.attempt) {
                    try {
                        hasPending = Boolean(this.pendingQueueKey && JSON.parse(localStorage.getItem(this.pendingQueueKey) || '[]').length > 0);
                    } catch (e) {}
                    const preservedQuestionStartedAt = hasPending ? this.attempt?.question_started_at : null;
                    this.attempt = data.attempt;
                    if (preservedQuestionStartedAt) {
                        this.attempt.question_started_at = preservedQuestionStartedAt;
                    }
                    if (!hasPending) this.syncCurrentIndexFromAttempt();
                }

                if (data.room && prevStatus !== data.room.status) {
                    this.routeByState();
                } else if (data.attempt && document.getElementById('arena-exam-view')) {
                    if (this.attempt.status === 'SUBMITTED' || this.attempt.status === 'FORCED') {
                        this.renderLeaderboardView();
                    } else if (
                        !hasPending &&
                        this.room?.status === 'IN_PROGRESS' &&
                        this.attempt.status === 'IN_PROGRESS' &&
                        this._lastAnimatedQuestionIndex !== undefined &&
                        this._lastAnimatedQuestionIndex < this.currentIndex
                    ) {
                        this.routeByState();
                    }
                }
                if (
                    this.room?.status === 'FINISHED' ||
                    (this.room?.status === 'IN_PROGRESS' && this.attempt && (this.attempt.status === 'SUBMITTED' || this.attempt.status === 'FORCED'))
                ) {
                    clearInterval(this.pollTimer);
                    this.pollTimer = null;
                    this.refreshLobbyOrLeaderboard();
                }
            } catch (e) {
                // Keep polling alive across transient network failures.
            }
        },

        syncCurrentIndexFromAttempt() {
            const raw = this.attempt?.current_index;
            const index = raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw))
                ? Math.max(0, Number(raw))
                : Math.max(0, Number(this.currentIndex ?? 0) || 0);
            this.currentIndex = Array.isArray(this.questions) && this.questions.length > 0
                ? Math.min(index, this.questions.length)
                : index;
        },

        routeByState() {
            if (!this.room || !this.attempt) return;
            if (
                this.attempt.status === 'SUBMITTED' ||
                this.attempt.status === 'FORCED' ||
                this.room.status === 'FINISHED' ||
                this.room.status === 'CANCELLED'
            ) {
                this.renderLeaderboardView();
                return;
            }
            this.renderExamView();
        },

        async refreshLobbyOrLeaderboard() {
            const client = getClient();
            if (!client || !this.room?.id) return;
            const sessionToken = String(this.sessionToken || this.attempt?.active_session_token || window.dbService?.getAdminSessionToken?.() || '').trim();
            const { data, error } = await client.rpc('arena_get_leaderboard', { p_room_id: this.room.id, p_session_token: sessionToken });
            const lbEl = document.getElementById('arena-lb-rows');
            if (!lbEl) return;
            if (error) {
                lbEl.innerHTML = `<tr><td colspan="6" class="py-4 text-center text-rose-400">Không thể tải bảng xếp hạng: ${esc(error.message)}</td></tr>`;
                return;
            }
            if (Array.isArray(data)) {
                lbEl.innerHTML = this.buildLeaderboardRowsHtml(data);
            }
        },

        renderExamView() {
            const stage = document.getElementById('arena-stage');
            if (!stage) return;
            const needFsPrompt = Boolean(this.room?.require_fullscreen && document.documentElement.requestFullscreen && !document.fullscreenElement);
            if (needFsPrompt) {
                document.documentElement.requestFullscreen().catch(() => {});
            }
            this.updateLockdownUI(true);
            this.bindAntiCheat();

            if (this.currentIndex >= this.questions.length) {
                let pendingCount = 0;
                try { pendingCount = JSON.parse(localStorage.getItem(this.pendingQueueKey) || '[]').length; } catch (e) {}
                if (pendingCount && this.room?.status === 'IN_PROGRESS') {
                    const warn = document.getElementById('arena-warning-banner');
                    if (warn) {
                        warn.textContent = 'Đang chờ đồng bộ đáp án cuối qua mạng. Hệ thống sẽ tự thử lại.';
                        warn.classList.remove('hidden');
                    }
                    this.flushPendingAnswers();
                    return;
                }
                this.finishAttempt('USER_SUBMIT').catch(() => {
                    try { if (this.pendingFinishKey) localStorage.setItem(this.pendingFinishKey, 'USER_SUBMIT'); } catch (e) {}
                });
                return;
            }
            const q = this.questions[this.currentIndex];
            const totalQ = this.questions.length;
            const displayValue = (value) => {
                const raw = window.MathNotation?.readValue ? window.MathNotation.readValue(value) : value;
                return typeof raw === 'object' ? (raw?.text ?? raw?.math ?? '') : raw;
            };
            const shouldAnimateQuestion = this._lastAnimatedQuestionIndex !== undefined
                && this._lastAnimatedQuestionIndex !== this.currentIndex;
            this._lastAnimatedQuestionIndex = this.currentIndex;
            const safeImgHtml = isSafeImageUrl(q.image_url)
                ? `<div class="my-2"><img src="${esc(q.image_url)}" alt="Hình minh họa câu hỏi" class="max-h-56 w-auto mx-auto rounded-xl border border-slate-700 object-contain"></div>`
                : '';

            let answerAreaHtml = '';
            if (q.qType === 'short_answer') {
                answerAreaHtml = `
                    <div class="space-y-2">
                        <div class="flex gap-2">
                            <input id="arena-short-input" type="text" placeholder="Nhập đáp án..." class="flex-1 px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-base sm:text-sm select-text outline-none focus:border-sky-400 transition duration-200">
                            <button id="arena-short-submit" type="button" class="px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-sky-600 text-white font-bold text-xs cursor-pointer transition duration-200">Gửi</button>
                        </div>
                        <p id="arena-short-hint" class="hidden text-xs text-amber-300 font-semibold"></p>
                    </div>
                `;
            } else if (q.qType === 'tf_group') {
                const stmts = Array.isArray(q.statements) ? q.statements : [];
                const labels = ['a', 'b', 'c', 'd', 'e', 'f'];
                answerAreaHtml = `
                    <div class="space-y-2.5" id="arena-tf-group">
                        ${stmts.map((st, idx) => `
                            <div class="p-3 rounded-xl bg-slate-900 border border-slate-700/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                                <div class="text-sm text-slate-100 leading-relaxed flex-1">
                                    <span class="font-extrabold text-amber-300 mr-1.5">${labels[idx] || (idx + 1)})</span>
                                    <span>${esc(st?.text || '')}</span>
                                </div>
                                <div class="flex items-center gap-2 shrink-0">
                                    <button type="button" class="arena-tf-btn px-3.5 py-1.5 rounded-lg border border-slate-600 bg-slate-800 hover:border-emerald-400 text-xs font-bold text-slate-200 cursor-pointer transition" data-tf-idx="${idx}" data-tf-val="true">Đúng</button>
                                    <button type="button" class="arena-tf-btn px-3.5 py-1.5 rounded-lg border border-slate-600 bg-slate-800 hover:border-rose-400 text-xs font-bold text-slate-200 cursor-pointer transition" data-tf-idx="${idx}" data-tf-val="false">Sai</button>
                                </div>
                            </div>
                        `).join('')}
                        <p id="arena-tf-hint" class="hidden text-xs text-amber-300 font-semibold"></p>
                        <button id="arena-tf-submit" type="button" class="w-full py-2.5 rounded-xl bg-blue-700 hover:bg-sky-600 text-white font-bold text-xs cursor-pointer transition duration-200">
                            <i class="fa-solid fa-paper-plane mr-1"></i> Gửi đáp án Đúng/Sai
                        </button>
                    </div>
                `;
            } else {
                answerAreaHtml = `
                    <div class="grid grid-cols-1 gap-2">
                        ${(q.options || []).map((opt, idx) => `
                            <button type="button" class="arena-opt-btn text-left px-4 py-3 rounded-xl bg-slate-900 hover:bg-sky-600/20 border border-slate-700 hover:border-sky-400 text-sm text-slate-100 flex items-center gap-3 cursor-pointer transition duration-200" data-opt-idx="${idx}">
                                <span class="w-7 h-7 rounded-lg bg-slate-800 border border-slate-600 flex items-center justify-center font-bold text-xs shrink-0">${['A', 'B', 'C', 'D'][idx] || idx + 1}</span>
                                <span>${esc(displayValue(opt))}</span>
                            </button>
                        `).join('')}
                    </div>
                `;
            }

            const questionCardHtml = `
                <div id="arena-question-card" class="${shouldAnimateQuestion ? 'arena-question-enter ' : ''}relative overflow-hidden p-4 rounded-2xl bg-slate-950/70 border border-slate-800 space-y-3">
                    <div aria-hidden="true" class="pointer-events-none select-none absolute inset-0 flex flex-wrap items-center justify-center gap-8 -rotate-12 opacity-[0.06] text-[11px] font-mono font-bold text-slate-200 overflow-hidden">
                        ${new Array(8).fill(0).map(() => `<span>${esc(this.attempt?.player_name || '')} • ${esc(this.room?.room_code || '')}</span>`).join('')}
                    </div>
                    <div class="relative z-10 text-sm sm:text-base font-bold text-white leading-relaxed">${esc(q.question)}</div>
                    <div class="relative z-10">${safeImgHtml}</div>
                    <div class="relative z-10">${answerAreaHtml}</div>
                </div>
            `;

            const existingExamEl = document.getElementById('arena-exam-view');
            const existingCardEl = document.getElementById('arena-question-card');
            if (existingExamEl && existingCardEl && shouldAnimateQuestion) {
                const progressEl = document.getElementById('arena-q-progress-text');
                if (progressEl) progressEl.textContent = `Câu ${this.currentIndex + 1} / ${totalQ}`;
                const scoreEl = document.getElementById('arena-live-score');
                if (scoreEl) scoreEl.textContent = String(this.attempt?.score || 0);
                const violEl = document.getElementById('arena-live-violations');
                if (violEl) violEl.textContent = `${this.attempt?.violation_count || 0}/${this.room?.max_violations ?? 0}`;
                if (this.room?.per_question_sec) {
                    const qTimerEl = document.getElementById('arena-q-timer');
                    const qBarEl = document.getElementById('arena-q-bar');
                    if (qTimerEl) {
                        qTimerEl.textContent = `${this.room.per_question_sec}s`;
                        qTimerEl.classList.remove('timer-critical-pulse');
                    }
                    if (qBarEl) qBarEl.style.width = '100%';
                }
                existingCardEl.outerHTML = questionCardHtml;
            } else {
                stage.innerHTML = `
                    <div id="arena-exam-view" class="space-y-4 select-none">
                        <div class="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-slate-950/80 border border-slate-800">
                            <span id="arena-q-progress-text" class="text-xs font-bold text-sky-300">Câu ${this.currentIndex + 1} / ${totalQ}</span>
                            <div class="flex items-center gap-3 text-xs font-mono font-bold">
                                <span class="text-emerald-400">Điểm: <b id="arena-live-score">${this.attempt?.score || 0}</b></span>
                                <span class="text-rose-400">Vi phạm: <b id="arena-live-violations">${this.attempt?.violation_count || 0}/${this.room?.max_violations ?? 0}</b></span>
                                <span class="px-2.5 py-1 rounded-lg bg-amber-500/15 text-amber-300 border border-amber-500/30">
                                    <i class="fa-regular fa-clock mr-1"></i><span id="arena-match-timer">--:--</span>
                                </span>
                            </div>
                        </div>
                        ${this.room?.per_question_sec ? `
                            <div class="space-y-1">
                                <div class="flex justify-between text-[11px] text-slate-400">
                                    <span>Thời gian câu hiện tại</span>
                                    <b id="arena-q-timer" class="text-cyan-300">${this.room.per_question_sec}s</b>
                                </div>
                                <div class="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                                    <div id="arena-q-bar" class="h-full bg-gradient-to-r from-sky-400 to-blue-600 transition-all duration-200" style="width:100%"></div>
                                </div>
                            </div>
                        ` : ''}
                        <div id="arena-warning-banner" class="hidden p-2.5 rounded-xl bg-rose-500/20 border border-rose-500/40 text-rose-200 text-xs font-bold"></div>
                        ${needFsPrompt ? `
                            <div id="arena-fs-prompt" class="p-2.5 rounded-xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-between gap-2 text-xs text-amber-200">
                                <span><i class="fa-solid fa-expand mr-1.5"></i> Phòng thi yêu cầu chế độ toàn màn hình.</span>
                                <button type="button" id="arena-fs-btn" class="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold cursor-pointer shrink-0">Bật toàn màn hình</button>
                            </div>
                        ` : ''}
                        ${questionCardHtml}
                    </div>
                `;

                const examEl = document.getElementById('arena-exam-view');
                document.getElementById('arena-fs-btn')?.addEventListener('click', () => {
                    document.documentElement.requestFullscreen?.().then(() => {
                        document.getElementById('arena-fs-prompt')?.classList.add('hidden');
                    }).catch(() => {});
                });
                if (examEl) {
                    ['copy', 'cut', 'paste', 'contextmenu'].forEach((evt) => {
                        examEl.addEventListener(evt, (e) => {
                            if (e.target.id === 'arena-short-input' && evt === 'paste') return;
                            e.preventDefault();
                        });
                    });
                }
            }

            const activeCardEl = document.getElementById('arena-question-card');
            if (activeCardEl) {
                renderMathSafe(activeCardEl);
            }

            document.querySelectorAll('.arena-opt-btn').forEach((btn) => {
                btn.addEventListener('click', () => this.submitAnswer(q.id, Number(btn.dataset.optIdx), null, null));
            });

            const submitShort = () => {
                const val = document.getElementById('arena-short-input')?.value?.trim();
                const hint = document.getElementById('arena-short-hint');
                if (!val) {
                    if (hint) {
                        hint.textContent = 'Vui lòng nhập đáp án trước khi gửi.';
                        hint.classList.remove('hidden');
                    }
                    return;
                }
                if (hint) hint.classList.add('hidden');
                this.submitAnswer(q.id, null, String(val).trim().replace(/,/g, '.'), null);
            };
            document.getElementById('arena-short-submit')?.addEventListener('click', submitShort);
            document.getElementById('arena-short-input')?.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submitShort();
                }
            });

            if (q.qType === 'tf_group') {
                const stmtsCount = Array.isArray(q.statements) ? q.statements.length : 0;
                const tfSelections = new Array(stmtsCount).fill(null);
                document.querySelectorAll('.arena-tf-btn').forEach((btn) => {
                    btn.addEventListener('click', () => {
                        const idx = Number(btn.dataset.tfIdx);
                        const val = btn.dataset.tfVal === 'true';
                        tfSelections[idx] = val;
                        document.querySelectorAll(`.arena-tf-btn[data-tf-idx="${idx}"]`).forEach((b) => {
                            const isSelected = (b.dataset.tfVal === 'true') === val;
                            b.classList.remove('bg-emerald-600', 'border-emerald-400', 'bg-rose-600', 'border-rose-400', 'text-white');
                            b.classList.add('bg-slate-800', 'border-slate-600', 'text-slate-200');
                            if (isSelected) {
                                b.classList.remove('bg-slate-800', 'border-slate-600', 'text-slate-200');
                                b.classList.add(val ? 'bg-emerald-600' : 'bg-rose-600', val ? 'border-emerald-400' : 'border-rose-400', 'text-white');
                            }
                        });
                        document.getElementById('arena-tf-hint')?.classList.add('hidden');
                    });
                });
                document.getElementById('arena-tf-submit')?.addEventListener('click', () => {
                    if (tfSelections.some((v) => v === null)) {
                        const hint = document.getElementById('arena-tf-hint');
                        if (hint) {
                            hint.textContent = 'Vui lòng chọn Đúng hoặc Sai cho tất cả các ý.';
                            hint.classList.remove('hidden');
                        }
                        return;
                    }
                    this.submitAnswer(q.id, null, null, tfSelections);
                });
            }

            this.startExamTimers(q.id);
        },

        startExamTimers(questionId) {
            clearInterval(this.tickTimer);
            const attemptStartMs = this.attempt?.started_at ? new Date(this.attempt.started_at).getTime() : this.serverNowMs();
            const matchEndMs = this.room?.match_duration_sec ? (attemptStartMs + Number(this.room.match_duration_sec) * 1000) : null;
            const qStartMs = this.attempt?.question_started_at ? new Date(this.attempt.question_started_at).getTime() : this.serverNowMs();
            const perQSec = Number(this.room?.per_question_sec || 0);

            this.tickTimer = setInterval(() => {
                const nowMs = this.serverNowMs();
                if (matchEndMs) {
                    const remainSec = Math.max(0, (matchEndMs - nowMs) / 1000);
                    const el = document.getElementById('arena-match-timer');
                    if (el) {
                        el.textContent = fmtClock(remainSec);
                        el.classList.toggle('timer-critical-pulse', remainSec <= 10 && remainSec > 0);
                    }
                    if (remainSec <= 0) {
                        el?.classList.remove('timer-critical-pulse');
                        clearInterval(this.tickTimer);
                        this.tickTimer = null;
                        this.finishAttempt('TIME_UP');
                        return;
                    }
                }
                if (perQSec > 0) {
                    const elapsedSec = Math.max(0, (nowMs - qStartMs) / 1000);
                    const qRemain = Math.max(0, perQSec - elapsedSec);
                    const qEl = document.getElementById('arena-q-timer');
                    const qBar = document.getElementById('arena-q-bar');
                    if (qEl) {
                        qEl.textContent = `${Math.ceil(qRemain)}s`;
                        qEl.classList.toggle('timer-critical-pulse', qRemain <= 10 && qRemain > 0);
                    }
                    if (qBar) qBar.style.width = `${Math.max(0, Math.min(100, (qRemain / perQSec) * 100))}%`;
                    if (qRemain <= 0) {
                        qEl?.classList.remove('timer-critical-pulse');
                        clearInterval(this.tickTimer);
                        this.tickTimer = null;
                        this.submitAnswer(questionId, null, '', null);
                    }
                }
            }, 250);
        },

        setAnswerControlsDisabled(disabled) {
            document.querySelectorAll('.arena-opt-btn, .arena-tf-btn, #arena-short-submit, #arena-tf-submit').forEach((el) => {
                el.disabled = disabled;
                el.classList.toggle('opacity-60', disabled);
                el.classList.toggle('pointer-events-none', disabled);
            });
        },

        async submitAnswer(questionId, selectedDisplay, textAnswer, tfAnswers = null) {
            if (this.isSubmitting) return;
            this.sessionToken = validSessionToken(this.sessionToken);
            if (!this.sessionToken || !this.attempt?.id || !questionId) return;
            this.isSubmitting = true;
            this.setAnswerControlsDisabled(true);

            try {
                this.submissionSeq += 1;
                const qStartMs = this.attempt?.question_started_at
                    ? new Date(this.attempt.question_started_at).getTime()
                    : this.serverNowMs();
                const clientElapsedMs = Math.max(0, Math.round(this.serverNowMs() - qStartMs));

                const payload = {
                    p_attempt_id: this.attempt.id,
                    p_session_token: this.sessionToken,
                    p_question_id: questionId,
                    p_selected_display: selectedDisplay,
                    p_text_answer: textAnswer,
                    p_submission_seq: this.submissionSeq,
                    p_tf_answers: tfAnswers
                };

                const client = getClient();
                if (!navigator.onLine || !client) {
                    this.enqueuePendingAnswer({
                        ...payload,
                        p_is_offline_sync: true,
                        p_client_elapsed_ms: clientElapsedMs,
                        _retryCount: 0
                    });
                    if (this.attempt) {
                        this.attempt.question_started_at = new Date(this.serverNowMs()).toISOString();
                    }
                    this.currentIndex += 1;
                    this.renderExamView();
                    return;
                }

                const { data, error } = await client.rpc('arena_submit_answer', payload);
                if (error) {
                    if (String(error.message || '').includes('SESSION_REPLACED')) return this.renderSessionReplaced();
                    if (String(error.message || '').includes('MATCH_TIME_UP')) return this.renderLeaderboardView();
                    if (isTerminalSubmitError(error)) {
                        const warn = document.getElementById('arena-warning-banner');
                        if (warn) {
                            warn.textContent = `Không thể gửi đáp án: ${error.message || 'Lỗi dữ liệu từ máy chủ.'}`;
                            warn.classList.remove('hidden');
                        }
                        this.setAnswerControlsDisabled(false);
                        return;
                    }
                    this.enqueuePendingAnswer({
                        ...payload,
                        p_is_offline_sync: true,
                        p_client_elapsed_ms: clientElapsedMs,
                        _retryCount: 0
                    });
                    if (this.attempt) {
                        this.attempt.question_started_at = new Date(this.serverNowMs()).toISOString();
                    }
                } else if (data?.attempt) {
                    this.attempt = data.attempt;
                }
                if (
                    data?.error === 'MATCH_TIME_UP' ||
                    data?.match_time_up ||
                    this.attempt?.finish_reason === 'TIME_UP'
                ) {
                    this.renderLeaderboardView();
                    return;
                }
                if (data?.already_submitted || this.attempt?.status === 'SUBMITTED' || this.attempt?.status === 'FORCED') {
                    this.routeByState();
                    return;
                }
                this.currentIndex = Math.max(this.currentIndex + 1, Number(this.attempt?.current_index || 0));
                this.renderExamView();
            } catch (e) {
                this.enqueuePendingAnswer({
                    p_attempt_id: this.attempt?.id,
                    p_session_token: this.sessionToken,
                    p_question_id: questionId,
                    p_selected_display: selectedDisplay,
                    p_text_answer: textAnswer,
                    p_submission_seq: this.submissionSeq,
                    p_tf_answers: tfAnswers,
                    p_is_offline_sync: true,
                    _retryCount: 0
                });
                if (this.attempt) this.attempt.question_started_at = new Date(this.serverNowMs()).toISOString();
                this.currentIndex += 1;
                this.setAnswerControlsDisabled(false);
                this.renderExamView();
            } finally {
                this.isSubmitting = false;
            }
        },

        enqueuePendingAnswer(payload) {
            if (!this.pendingQueueKey) return;
            const token = validSessionToken(payload?.p_session_token || this.sessionToken);
            if (!token) return;
            try {
                const parsed = JSON.parse(localStorage.getItem(this.pendingQueueKey) || '[]');
                const list = Array.isArray(parsed) ? parsed.filter((item) => validSessionToken(item?.p_session_token)) : [];
                payload = { ...payload, p_session_token: token };
                if (!list.some((x) => x.p_question_id === payload.p_question_id)) {
                    list.push(payload);
                }
                localStorage.setItem(this.pendingQueueKey, JSON.stringify(list));
            } catch (e) {}
        },

        async flushPendingAnswers() {
            const client = getClient();
            if (!client || !navigator.onLine || !this.pendingQueueKey || this.isFlushingQueue) return;
            this.sessionToken = validSessionToken(this.sessionToken);
            if (!this.sessionToken || !this.attempt?.id) return;
            let list = [];
            try {
                const parsed = JSON.parse(localStorage.getItem(this.pendingQueueKey) || '[]');
                list = Array.isArray(parsed) ? parsed : [];
            } catch (e) { list = []; }
            let pendingFinishReason = '';
            try { pendingFinishReason = this.pendingFinishKey ? (localStorage.getItem(this.pendingFinishKey) || '') : ''; } catch (e) {}

            if (!list.length && !pendingFinishReason) return;

            this.isFlushingQueue = true;
            try {
                const remaining = [];
                let sessionReplaced = false;
                let matchTimeUp = false;
                for (const item of list) {
                    if (!item || validSessionToken(item.p_session_token) !== this.sessionToken) continue;
                    const { _retryCount = 0, ...rpcPayload } = item || {};
                    let data = null;
                    let error = null;
                    try {
                        ({ data, error } = await client.rpc('arena_submit_answer', rpcPayload));
                    } catch (e) {
                        error = e;
                    }
                    if (error) {
                        const msg = String(error.message || '');
                        if (/SESSION_REPLACED/i.test(msg)) {
                            sessionReplaced = true;
                            break;
                        }
                        if (/MATCH_TIME_UP/i.test(msg)) {
                            matchTimeUp = true;
                            continue;
                        }
                        const nextRetry = (Number(_retryCount) || 0) + 1;
                        if (!isTerminalSubmitError(error) && nextRetry < MAX_PENDING_RETRIES) {
                            remaining.push({ ...rpcPayload, _retryCount: nextRetry });
                        }
                    } else {
                        if (data?.attempt) {
                            this.attempt = data.attempt;
                            this.syncCurrentIndexFromAttempt();
                        }
                        if (data?.error === 'MATCH_TIME_UP' || data?.match_time_up || this.attempt?.finish_reason === 'TIME_UP') {
                            matchTimeUp = true;
                        }
                    }
                }
                try {
                    if (remaining.length) localStorage.setItem(this.pendingQueueKey, JSON.stringify(remaining));
                    else localStorage.removeItem(this.pendingQueueKey);
                } catch (e) {}

                if (sessionReplaced) {
                    this.renderSessionReplaced();
                    return;
                }
                if (matchTimeUp && (document.getElementById('arena-exam-view') || document.getElementById('arena-lb-rows'))) {
                    this.renderLeaderboardView();
                }

                if (remaining.length === 0 && pendingFinishReason && this.attempt?.id) {
                    const { data: finData, error: finErr } = await client.rpc('arena_finish_attempt', {
                        p_attempt_id: this.attempt.id,
                        p_session_token: this.sessionToken,
                        p_reason: pendingFinishReason
                    });
                    if (finErr) {
                        if (String(finErr.message || '').includes('SESSION_REPLACED')) {
                            try { localStorage.removeItem(this.pendingFinishKey); } catch (e) {}
                            this.renderSessionReplaced();
                            return;
                        }
                        if (isTerminalSubmitError(finErr)) {
                            try { localStorage.removeItem(this.pendingFinishKey); } catch (e) {}
                        }
                        return;
                    }
                    if (finData) {
                        this.attempt = finData;
                        this.syncCurrentIndexFromAttempt();
                    }
                    try { localStorage.removeItem(this.pendingFinishKey); } catch (e) {}
                    if (
                        (this.attempt?.status === 'SUBMITTED' || this.attempt?.status === 'FORCED') &&
                        (document.getElementById('arena-exam-view') || document.getElementById('arena-lb-rows'))
                    ) {
                        this.renderLeaderboardView();
                    }
                }
            } catch (e) {
                // Preserve the queue when the network drops during a flush.
            } finally {
                this.isFlushingQueue = false;
            }
        },

        async flushPendingViolations() {
            const client = getClient();
            if (!client || !navigator.onLine || !this.attempt?.id) return;
            this.sessionToken = validSessionToken(this.sessionToken);
            if (!this.sessionToken) return;
            const key = `arena_pending_violations_${this.attempt.id}`;
            let list = [];
            try {
                const parsed = JSON.parse(localStorage.getItem(key) || '[]');
                list = Array.isArray(parsed) ? parsed : [];
            } catch (e) { return; }
            const remaining = [];
            for (const payload of list) {
                if (!payload || validSessionToken(payload.p_session_token) !== this.sessionToken) continue;
                try {
                    const { data, error } = await client.rpc('arena_log_violation', payload);
                    if (error) remaining.push(payload);
                    else if (data?.attempt) this.attempt = data.attempt;
                } catch (e) {
                    remaining.push(payload);
                }
            }
            try {
                if (remaining.length) localStorage.setItem(key, JSON.stringify(remaining));
                else localStorage.removeItem(key);
            } catch (e) {}
        },

        bindAntiCheat() {
            if (this.antiCheatBound) return;
            this.antiCheatBound = true;
            this._onVisibility = () => {
                if (document.hidden) {
                    this.showPrivacyShield('Bạn vừa chuyển tab hoặc ẩn trình duyệt. Quay lại để tiếp tục làm bài.');
                    this.handleViolation('TAB_SWITCH');
                } else if (!this.room?.require_fullscreen || !document.documentElement.requestFullscreen || document.fullscreenElement) {
                    this.hidePrivacyShield();
                }
            };
            this._onBlur = () => {
                this.showPrivacyShield('Cửa sổ thi đấu vừa bị mất tiêu điểm. Nhấn quay lại để tiếp tục.');
                this.handleViolation('WINDOW_BLUR');
            };
            this._onFocus = () => {
                if (!document.hidden && (!this.room?.require_fullscreen || !document.documentElement.requestFullscreen || document.fullscreenElement)) {
                    this.hidePrivacyShield();
                }
            };
            this._onFullscreen = () => {
                if (this.room?.require_fullscreen && !document.fullscreenElement) {
                    this.showPrivacyShield('Phòng thi bắt buộc chế độ toàn màn hình. Bấm nút bên dưới để vào lại toàn màn hình.');
                    this.handleViolation('FULLSCREEN_EXIT');
                } else {
                    document.getElementById('arena-fs-prompt')?.classList.add('hidden');
                    if (!document.hidden) this.hidePrivacyShield();
                }
            };
            this._onBeforeUnload = (e) => {
                if (this.attempt?.status === 'IN_PROGRESS' && this.room?.status === 'IN_PROGRESS') {
                    e.preventDefault();
                    e.returnValue = '';
                }
            };
            this._onKeyGuard = (e) => {
                const key = String(e.key || '').toLowerCase();
                const mod = e.ctrlKey || e.metaKey;
                const isPrintScreen = e.key === 'PrintScreen' || e.code === 'PrintScreen';
                const isMacShot = e.metaKey && e.shiftKey && ['3', '4', '5'].includes(key);
                const isWinSnip = e.metaKey && e.shiftKey && key === 's';
                const isBlockedCombo = mod && (
                    key === 'p' || key === 's' || key === 'u' ||
                    (e.shiftKey && ['i', 'j', 'c'].includes(key))
                );
                if (isPrintScreen || isMacShot || isWinSnip || e.key === 'F12' || isBlockedCombo) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (isPrintScreen || isMacShot || isWinSnip) {
                        navigator.clipboard?.writeText?.('').catch(() => {});
                        this.showPrivacyShield('Phát hiện thao tác chụp ảnh màn hình! Nội dung đã bị che tạm thời.', 2000);
                        this.handleViolation('SCREENSHOT_ATTEMPT');
                    } else {
                        this.showPrivacyShield('Phím tắt in / lưu / kiểm tra trang bị vô hiệu hóa trong khi thi.', 1500);
                        this.handleViolation('RESTRICTED_SHORTCUT');
                    }
                }
            };
            document.addEventListener('visibilitychange', this._onVisibility);
            window.addEventListener('blur', this._onBlur);
            window.addEventListener('focus', this._onFocus);
            document.addEventListener('fullscreenchange', this._onFullscreen);
            window.addEventListener('beforeunload', this._onBeforeUnload);
            window.addEventListener('keydown', this._onKeyGuard, true);
        },

        unbindAntiCheat() {
            if (!this.antiCheatBound) return;
            this.antiCheatBound = false;
            document.removeEventListener('visibilitychange', this._onVisibility);
            window.removeEventListener('blur', this._onBlur);
            window.removeEventListener('focus', this._onFocus);
            document.removeEventListener('fullscreenchange', this._onFullscreen);
            window.removeEventListener('beforeunload', this._onBeforeUnload);
            window.removeEventListener('keydown', this._onKeyGuard, true);
        },

        async handleViolation(eventType) {
            if (!this.attempt?.id || this.attempt.status === 'SUBMITTED' || this.attempt.status === 'FORCED') return;
            this.sessionToken = validSessionToken(this.sessionToken);
            if (!this.sessionToken) return;
            const now = Date.now();
            if (now - this.lastViolationAt < 1000) return;
            this.lastViolationAt = now;

            const client = getClient();
            if (!client) return;
            const q = this.questions[this.currentIndex];
            const payload = {
                p_attempt_id: this.attempt.id,
                p_session_token: this.sessionToken,
                p_event_type: eventType,
                p_meta: { question_id: q?.id || null, index: this.currentIndex }
            };
            let data = null;
            let error = null;
            try {
                ({ data, error } = await client.rpc('arena_log_violation', payload));
            } catch (e) {
                error = e;
            }
            if (error) {
                try {
                    const key = `arena_pending_violations_${this.attempt.id}`;
                    const list = JSON.parse(localStorage.getItem(key) || '[]');
                    list.push(payload);
                    localStorage.setItem(key, JSON.stringify(list));
                } catch (e) {}
                return;
            }
            if (error && String(error.message || '').includes('SESSION_REPLACED')) {
                return this.renderSessionReplaced();
            }
            if (data?.attempt) this.attempt = data.attempt;
            const vEl = document.getElementById('arena-live-violations');
            if (vEl) vEl.textContent = `${this.attempt?.violation_count || 0}/${this.room?.max_violations ?? 0}`;
            const warn = document.getElementById('arena-warning-banner');
            if (warn) {
                const limit = Number(this.room?.max_violations || 0);
                warn.textContent = limit > 0
                    ? `Cảnh báo: Phát hiện ${eventType} (${this.attempt?.violation_count || 0}/${limit} lần).`
                    : `Cảnh báo: Phát hiện ${eventType}. Phòng thi không giới hạn số lần vi phạm.`;
                warn.classList.remove('hidden');
            }
            if (data?.forced) {
                clearInterval(this.tickTimer);
                this.tickTimer = null;
                this.unbindAntiCheat();
                this.renderLeaderboardView();
            }
        },

        async finishAttempt(reason = 'USER_SUBMIT') {
            this.sessionToken = validSessionToken(this.sessionToken);
            if (!this.sessionToken || !this.attempt?.id) return;
            this.unbindAntiCheat();
            clearInterval(this.tickTimer);
            this.tickTimer = null;
            this._lastAnimatedQuestionIndex = undefined;
            document.getElementById('arena-match-timer')?.classList.remove('timer-critical-pulse');
            document.getElementById('arena-q-timer')?.classList.remove('timer-critical-pulse');
            await this.flushPendingAnswers();
            const client = getClient();
            if (!navigator.onLine || !client) {
                if (this.pendingFinishKey) {
                    try { localStorage.setItem(this.pendingFinishKey, reason); } catch (e) {}
                }
                this.renderLeaderboardView();
                return;
            }
            if (this.attempt?.id) {
                const { data, error } = await client.rpc('arena_finish_attempt', {
                    p_attempt_id: this.attempt.id,
                    p_session_token: this.sessionToken,
                    p_reason: reason
                });
                if (error) {
                    if (String(error.message || '').includes('SESSION_REPLACED')) {
                        this.renderSessionReplaced();
                        return;
                    }
                    if (this.pendingFinishKey) {
                        try { localStorage.setItem(this.pendingFinishKey, reason); } catch (e) {}
                    }
                } else if (data) {
                    this.attempt = data;
                }
            }
            this.renderLeaderboardView();
        },

        renderSessionReplaced() {
            this.unbindAntiCheat();
            this.cleanupTimers();
            this.updateLockdownUI(false);
            const stage = document.getElementById('arena-stage');
            if (!stage) return;
            stage.innerHTML = `
                <div class="p-6 rounded-2xl bg-rose-500/15 border border-rose-500/40 text-center space-y-2">
                    <i class="fa-solid fa-user-lock text-3xl text-rose-400"></i>
                    <h3 class="text-base font-extrabold text-white">Phiên thi đã được mở ở thiết bị khác</h3>
                    <p class="text-xs text-rose-200">Mỗi tài khoản chỉ được phép thi trên một phiên hợp lệ tại một thời điểm.</p>
                </div>
            `;
        },

        buildLeaderboardRowsHtml(rows) {
            return rows.map((r, idx) => `
                <tr class="border-b border-slate-800/80 transition duration-200 ${r.id === this.attempt?.id ? 'bg-sky-500/15' : ''}">
                    <td class="py-2.5 px-2 font-black text-amber-400">#${idx + 1}</td>
                    <td class="py-2.5 px-2 font-bold text-white">${esc(r.player_name)}</td>
                    <td class="py-2.5 px-2 text-emerald-400 font-bold">${r.correct_count || 0}</td>
                    <td class="py-2.5 px-2 font-extrabold text-amber-300">${r.score || 0}</td>
                    <td class="py-2.5 px-2 text-slate-300 font-mono">${fmtMs(r.total_time_ms)}</td>
                    <td class="py-2.5 px-2 text-rose-400 font-bold">${r.violation_count || 0}</td>
                </tr>
            `).join('');
        },

        async renderLeaderboardView() {
            this.unbindAntiCheat();
            clearInterval(this.tickTimer);
            this.tickTimer = null;
            this._lastAnimatedQuestionIndex = undefined;
            document.getElementById('arena-match-timer')?.classList.remove('timer-critical-pulse');
            document.getElementById('arena-q-timer')?.classList.remove('timer-critical-pulse');
            this.updateLockdownUI(false);

            const stage = document.getElementById('arena-stage');
            if (!stage) return;
            let hasPendingSync = false;
            try {
                const qLen = this.pendingQueueKey ? JSON.parse(localStorage.getItem(this.pendingQueueKey) || '[]').length : 0;
                const fPending = this.pendingFinishKey ? Boolean(localStorage.getItem(this.pendingFinishKey)) : false;
                hasPendingSync = qLen > 0 || fPending;
            } catch (e) {}

            stage.innerHTML = `
                <div class="space-y-4">
                    ${hasPendingSync ? `
                        <div class="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs font-semibold">
                            <i class="fa-solid fa-wifi mr-1.5"></i> Đang ngoại tuyến hoặc chờ đồng bộ — đáp án của bạn đã được lưu tạm và sẽ tự động nộp khi có kết nối mạng.
                        </div>
                    ` : ''}
                    <div class="p-4 rounded-2xl bg-slate-950/70 border border-slate-800 flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <span class="text-[11px] font-bold uppercase text-emerald-400">Bảng xếp hạng trận đấu</span>
                            <h3 class="text-base font-extrabold text-white">${esc(this.room?.title || 'Phòng thi đấu')} (${esc(this.room?.room_code || '')})</h3>
                        </div>
                        <span class="px-3 py-1 rounded-full bg-sky-500/20 text-sky-300 text-xs font-bold">
                            Trạng thái của bạn: ${esc(this.attempt?.finish_reason || this.attempt?.status || 'SUBMITTED')}
                        </span>
                    </div>
                    <div class="overflow-x-auto rounded-xl border border-slate-800">
                        <table class="w-full text-left text-xs">
                            <thead class="bg-slate-950 text-slate-400 uppercase text-[10px]">
                                <tr>
                                    <th class="py-2.5 px-2">Hạng</th>
                                    <th class="py-2.5 px-2">Thí sinh</th>
                                    <th class="py-2.5 px-2">Đúng</th>
                                    <th class="py-2.5 px-2">Điểm</th>
                                    <th class="py-2.5 px-2">Thời gian</th>
                                    <th class="py-2.5 px-2">Vi phạm</th>
                                </tr>
                            </thead>
                            <tbody id="arena-lb-rows">
                                <tr><td colspan="6" class="py-2"><div class="skeleton-shimmer h-8 w-full rounded-lg"></div></td></tr>
                                <tr><td colspan="6" class="py-2"><div class="skeleton-shimmer h-8 w-full rounded-lg"></div></td></tr>
                                <tr><td colspan="6" class="py-2"><div class="skeleton-shimmer h-8 w-full rounded-lg"></div></td></tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            `;
            this.refreshLobbyOrLeaderboard();
        }
    };

    /* =========================================================================
       2. ADMIN ARENA HOST CONSOLE
       ========================================================================= */
    const ArenaHost = {
        selectedRoomId: null,
        mounted: false,
        pollTimer: null,

        mount(subjects = []) {
            const root = document.getElementById('arena-host-root');
            if (!root) return;
            if (!this.mounted) {
                this.mounted = true;
                root.innerHTML = `
                    <div class="arena-host-grid">
                        <section class="panel">
                            <div class="panel-title">
                                <div>
                                    <p class="eyebrow">COMPETITIVE ARENA</p>
                                    <h2>Tạo phòng thi đấu</h2>
                                    <p>Cấu hình chống gian lận, đồng hồ máy chủ và luật xếp hạng</p>
                                </div>
                            </div>
                            <form id="arena-create-form" class="form-grid">
                                <div class="form-grid two-columns">
                                    <label>Tên bài kiểm tra<input id="arena-host-title" value="Kiểm tra nhanh" required></label>
                                    <label>Môn học<select id="arena-host-subject"></select></label>
                                </div>
                                <div class="form-grid two-columns">
                                    <label>Thời gian toàn bài (giây)
                                        <input id="arena-host-duration" type="number" min="30" value="600">
                                    </label>
                                    <label>Giới hạn mỗi câu
                                        <select id="arena-host-perq">
                                            <option value="">Không giới hạn từng câu</option>
                                            <option value="15">15 giây / câu</option>
                                            <option value="20">20 giây / câu</option>
                                            <option value="30">30 giây / câu</option>
                                        </select>
                                    </label>
                                </div>
                                <div class="form-grid two-columns">
                                    <label>Vi phạm tối đa (tự nộp bài)
                                        <input id="arena-host-maxv" type="number" min="0" max="10" value="3">
                                    </label>
                                    <label>Đăng nhập đồng thời
                                        <select id="arena-host-concurrent">
                                            <option value="KICK_OLD">Ngắt phiên cũ, giữ phiên mới</option>
                                            <option value="BLOCK_NEW">Chặn thiết bị mới</option>
                                        </select>
                                    </label>
                                </div>
                                <label class="checkbox-label"><input id="arena-host-fs" type="checkbox"> Bắt buộc toàn màn hình</label>
                                <div id="arena-host-feedback" class="hidden" style="font-size:12px;font-weight:600;"></div>
                                <div class="form-actions">
                                    <button id="arena-create-submit" type="submit" class="button button-primary"><i class="fa-solid fa-plus"></i> Tạo mã kiểm tra</button>
                                </div>
                            </form>
                        </section>

                        <section class="panel">
                            <div class="panel-title">
                                <div>
                                    <p class="eyebrow">ACTIVE ROOMS</p>
                                    <h2>Danh sách phòng & Điều khiển</h2>
                                </div>
                                <button id="arena-host-refresh" type="button" class="button button-secondary compact"><i class="fa-solid fa-rotate"></i> Làm mới</button>
                            </div>
                            <div id="arena-host-rooms" class="stack-list"></div>
                        </section>
                    </div>

                    <section class="panel" style="margin-top:17px;">
                        <div class="panel-title">
                            <div>
                                <p class="eyebrow">TRANSPARENCY & AUDIT</p>
                                <h2>Bảng xếp hạng & Nhật ký kiểm toán</h2>
                                <p>Chọn một phòng ở trên để xem BXH và tra cứu vi phạm khiếu nại</p>
                            </div>
                        </div>
                        <div id="arena-host-detail"><p class="muted-copy">Chưa chọn phòng nào.</p></div>
                    </section>
                `;

                document.getElementById('arena-create-form')?.addEventListener('submit', (e) => {
                    e.preventDefault();
                    this.createRoom();
                });
                document.getElementById('arena-host-refresh')?.addEventListener('click', () => this.loadRooms());
            }

            const subjSel = document.getElementById('arena-host-subject');
            if (subjSel && Array.isArray(subjects) && subjects.length > 0) {
                subjSel.innerHTML = subjects.map((s) => `<option value="${esc(s.key)}">${esc(s.name)} (${esc(s.key)})</option>`).join('');
            }
            this.loadRooms();
            clearInterval(this.pollTimer);
            this.pollTimer = setInterval(() => {
                const pane = document.getElementById('arena-host-root');
                if (!pane || pane.closest('.hidden')) return;
                this.loadRooms();
                if (this.selectedRoomId) this.loadRoomDetail(this.selectedRoomId);
            }, 8000);
        },

        stopPolling() {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        },

        async createRoom() {
            const client = getClient();
            if (!client) return;
            const submitBtn = document.getElementById('arena-create-submit');
            const feedbackEl = document.getElementById('arena-host-feedback');
            if (submitBtn) submitBtn.disabled = true;
            try {
                const perQRaw = document.getElementById('arena-host-perq')?.value;
                const rawDuration = Number(document.getElementById('arena-host-duration')?.value);
                const rawMaxV = Number(document.getElementById('arena-host-maxv')?.value);

                const adminToken = window.dbService?.getAdminSessionToken?.() || sessionStorage.getItem('quiz_admin_session_token') || null;
                const { data, error } = await rpcWithAdminFallback(client, 'arena_create_room', {
                    p_title: document.getElementById('arena-host-title')?.value?.trim() || 'Bài kiểm tra',
                    p_subject_key: document.getElementById('arena-host-subject')?.value || 'history',
                    p_match_duration_sec: Number.isFinite(rawDuration) && rawDuration >= 30 ? rawDuration : 600,
                    p_per_question_sec: perQRaw ? Number(perQRaw) : null,
                    p_max_violations: Number.isFinite(rawMaxV) && rawMaxV >= 0 ? rawMaxV : 3,
                    p_concurrent_policy: document.getElementById('arena-host-concurrent')?.value || 'KICK_OLD',
                    p_require_fullscreen: Boolean(document.getElementById('arena-host-fs')?.checked),
                    p_admin_token: adminToken
                });
                if (error) {
                    alert(isMissingSchemaError(error)
                        ? 'Vui lòng chạy file supabase_arena_setup.sql trong Supabase SQL Editor trước khi tạo phòng.'
                        : `Không thể tạo phòng: ${error.message}`);
                    return;
                }
                this.selectedRoomId = data?.id || null;
                if (feedbackEl && data?.room_code) {
                    feedbackEl.textContent = `Đã tạo phòng thành công! Mã phòng: ${data.room_code}`;
                    feedbackEl.style.color = '#10b981';
                    feedbackEl.classList.remove('hidden');
                }
                await this.loadRooms();
            } finally {
                if (submitBtn) submitBtn.disabled = false;
            }
        },

        async loadRooms() {
            const client = getClient();
            const listEl = document.getElementById('arena-host-rooms');
            if (!client || !listEl) return;
            const { data, error } = await client.from('match_rooms').select('*').order('created_at', { ascending: false }).limit(12);
            if (error) {
                listEl.innerHTML = isMissingSchemaError(error)
                    ? '<p class="muted-copy">Chưa cài đặt bảng phòng thi đấu. Hãy chạy <code>supabase_arena_setup.sql</code> trong Supabase SQL Editor.</p>'
                    : `<p class="muted-copy">${esc(error.message)}</p>`;
                return;
            }
            if (!data || data.length === 0) {
                listEl.innerHTML = '<p class="muted-copy">Chưa có phòng thi đấu nào.</p>';
                return;
            }
            listEl.innerHTML = data.map((r) => `
                <div class="stack-item" style="flex-wrap:wrap;gap:10px;">
                    <div class="stack-item-main">
                        <b>${esc(r.title)} • <span style="color:var(--primary)">${esc(r.room_code)}</span></b>
                        <small>${esc(r.subject_key)} · ${Math.round((r.match_duration_sec || 600) / 60)} phút · Trạng thái: ${esc(r.status)}</small>
                    </div>
                    <div class="actions" style="display:flex;gap:6px;flex-wrap:wrap;">
                        <button type="button" class="button button-secondary compact" data-arena-copy="${esc(r.room_code)}"><i class="fa-solid fa-link"></i> Link</button>
                        ${r.status === 'IN_PROGRESS' ? `<button type="button" class="button button-danger-solid compact" data-arena-end="${esc(r.id)}"><i class="fa-solid fa-flag-checkered"></i> Đóng bài</button>` : ''}
                        <button type="button" class="button button-secondary compact" data-arena-inspect="${esc(r.id)}"><i class="fa-solid fa-magnifying-glass"></i> Chi tiết</button>
                    </div>
                </div>
            `).join('');

            listEl.querySelectorAll('[data-arena-copy]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const url = new URL('/', window.location.href);
                    url.searchParams.set('arena', btn.dataset.arenaCopy);
                    try {
                        if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
                        await navigator.clipboard.writeText(url.toString());
                        btn.classList.add('is-copied-feedback');
                        btn.innerHTML = '<i class="fa-solid fa-check"></i> Đã chép';
                    } catch (e) {
                        window.prompt('Sao chép liên kết phòng thi đấu:', url.toString());
                        btn.classList.remove('is-copied-feedback');
                        btn.innerHTML = '<i class="fa-solid fa-link"></i> Link';
                    }
                    setTimeout(() => {
                        if (btn.isConnected) {
                            btn.classList.remove('is-copied-feedback');
                            btn.innerHTML = '<i class="fa-solid fa-link"></i> Link';
                        }
                    }, 1500);
                });
            });
            listEl.querySelectorAll('[data-arena-end]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    btn.disabled = true;
                    try {
                        const adminToken = window.dbService?.getAdminSessionToken?.() || sessionStorage.getItem('quiz_admin_session_token') || null;
                        if (!window.confirm('Bạn có chắc muốn đóng bài và kết thúc phòng này?')) {
                            btn.disabled = false;
                            return;
                        }
                        const { error } = await rpcWithAdminFallback(client, 'arena_end_room', {
                            p_room_id: btn.dataset.arenaEnd,
                            p_admin_token: adminToken
                        });
                        if (error) {
                            alert(`Không thể đóng phòng: ${error.message}`);
                            return;
                        }
                        this.selectedRoomId = btn.dataset.arenaEnd;
                        await this.loadRooms();
                    } finally {
                        btn.disabled = false;
                    }
                });
            });
            listEl.querySelectorAll('[data-arena-inspect]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    this.selectedRoomId = btn.dataset.arenaInspect;
                    this.loadRoomDetail(this.selectedRoomId);
                });
            });

            if (this.selectedRoomId) this.loadRoomDetail(this.selectedRoomId);
        },

        async loadRoomDetail(roomId) {
            const client = getClient();
            const detailEl = document.getElementById('arena-host-detail');
            if (!client || !detailEl || !roomId) return;

            const adminToken = window.dbService?.getAdminSessionToken?.() || sessionStorage.getItem('quiz_admin_session_token') || null;
            const [{ data: attempts, error: lbErr }, { data: logs, error: logErr }] = await Promise.all([
                client.rpc('arena_get_leaderboard', { p_room_id: roomId, p_session_token: String(adminToken || '').trim() }),
                rpcWithAdminFallback(client, 'arena_get_audit_logs', { p_room_id: roomId, p_admin_token: adminToken })
            ]);
            if (lbErr || logErr) {
                detailEl.innerHTML = `<p class="muted-copy">Không thể tải dữ liệu phòng: ${esc(lbErr?.message || logErr?.message || 'Lỗi không xác định')}</p>`;
                return;
            }

            detailEl.innerHTML = `
                <div class="table-wrap" style="margin-bottom:16px;">
                    <table>
                        <thead>
                            <tr><th>Hạng</th><th>Thí sinh</th><th>Trạng thái</th><th>Đúng</th><th>Điểm</th><th>Thời gian</th><th>Vi phạm</th></tr>
                        </thead>
                        <tbody>
                            ${(attempts || []).map((a, i) => `
                                <tr>
                                    <td><b>#${i + 1}</b></td>
                                    <td>${esc(a.player_name)}</td>
                                    <td>${esc(a.finish_reason || a.status)}</td>
                                    <td>${a.correct_count || 0}</td>
                                    <td><b>${a.score || 0}</b></td>
                                    <td>${fmtMs(a.total_time_ms)}</td>
                                    <td>${a.violation_count || 0}</td>
                                </tr>
                            `).join('') || '<tr><td colspan="7">Chưa có thí sinh tham gia.</td></tr>'}
                        </tbody>
                    </table>
                </div>
                <h3 style="font-size:13px;margin:0 0 8px;">Nhật ký kiểm toán & chống gian lận gần nhất</h3>
                <div class="stack-list">
                    ${(logs || []).map((l) => `
                        <div class="stack-item">
                            <div class="stack-item-main">
                                <b>${esc(l.player_name)} — ${esc(l.event_type)}</b>
                                <small>${new Date(l.created_at).toLocaleTimeString('vi-VN')} · ${esc(JSON.stringify(l.meta || {}))}</small>
                            </div>
                        </div>
                    `).join('') || '<p class="muted-copy">Chưa có nhật ký.</p>'}
                </div>
            `;
        }
    };

    window.ArenaClient = ArenaClient;
    window.ArenaHost = ArenaHost;

    document.addEventListener('DOMContentLoaded', () => {
        const params = new URLSearchParams(window.location.search);
        const arenaCode = params.get('arena');
        if (arenaCode && document.getElementById('btn-start-quiz')) {
            setTimeout(() => ArenaClient.openJoinModal(arenaCode), 350);
        }
    });
})();
