// 100ピタッ‼︎ client
/* global io */
(() => {
  const $ = (id) => document.getElementById(id);

  // socket.io.js が読み込めなかった場合（Renderコールドスタート直後の404など）は
  // JSを黙って死なせず、1回だけ自動リロード → だめなら手動ボタンを出す
  if (typeof io === 'undefined') {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;inset:0;z-index:200;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;background:#FFF6E8;color:#3B2A1E;font-weight:700;padding:24px;text-align:center;line-height:1.8;';
    const msg = document.createElement('div');
    const btn = document.createElement('button');
    btn.textContent = '再読み込み';
    btn.style.cssText = 'background:#FF5A3C;color:#fff;border:none;border-radius:12px;padding:13px 32px;font-size:16px;font-weight:700;font-family:inherit;cursor:pointer;';
    btn.addEventListener('click', () => location.reload());
    box.appendChild(msg);
    box.appendChild(btn);
    document.body.appendChild(box);
    if (!sessionStorage.getItem('pt-io-retry')) {
      sessionStorage.setItem('pt-io-retry', '1');
      msg.textContent = '💯 サーバーが起き上がるのを待っています…\n5秒後に自動で再読み込みします';
      btn.style.display = 'none';
      setTimeout(() => location.reload(), 5000);
    } else {
      msg.textContent = 'サーバーにつながらなかった…\n少し待ってから再読み込みしてね';
    }
    return;
  }
  sessionStorage.removeItem('pt-io-retry');

  // 切れたら早めにつなぎ直す（既定は1〜5秒の間隔で待つ）
  const socket = io({ reconnectionDelay: 500, reconnectionDelayMax: 2000 });

  // ---- 端末ごとのID（タブ単位。リロード・回線切れに耐える） ----
  const pid = (() => {
    let v = sessionStorage.getItem('pt-pid');
    if (!v) {
      v = Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem('pt-pid', v);
    }
    return v;
  })();

  const TEAMS = {
    A: { name: 'Aチーム', cls: 't-a' },
    B: { name: 'Bチーム', cls: 't-b' },
    C: { name: 'Cチーム', cls: 't-c' },
    D: { name: 'Dチーム', cls: 't-d' },
  };
  const PHASE_LABEL = { questioning: '出題', answering: '回答', result: '結果発表', final: '最終結果' };
  const SCREENS = ['scr-home', 'scr-lobby', 'scr-question', 'scr-answer', 'scr-result', 'scr-final'];

  let S = null;
  let lastPhase = null;
  let lastRound = 0;
  let joinedCode = sessionStorage.getItem('pt-room') || null;
  let superseded = false;      // 別タブ・別端末に席を取られて待機中
  let lastStateAt = 0;         // サーバーから最後に応答が届いた時刻
  let lastRecycleAt = 0;       // 接続を作り直した時刻（連発防止）

  // 再構築キー（stateが来るたびにDOMを作り直して入力を消さないためのガード）
  let askKey = '';
  let qListKey = '';
  let answerKey = '';
  let recapKey = '';
  let resultKey = '';
  let finalKey = '';
  let revealTimers = [];
  let toastTimer = null;

  function show(id) {
    SCREENS.forEach(s => $(s).classList.toggle('hide', s !== id));
  }
  function toast(msg) {
    if (!msg) return;
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hide');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hide'), 2600);
  }
  function clearEl(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function teamChip(tid, lg) {
    if (!tid) return el('span', 'tchip t-none' + (lg ? ' lg' : ''), '-');
    return el('span', `tchip ${TEAMS[tid].cls}` + (lg ? ' lg' : ''), tid);
  }
  function membersOf(tid) {
    return S.players.filter(p => p.teamId === tid).map(p => p.name).join('・');
  }
  // ゴールとの関係を短い言葉に（あと○○／○○オーバー／ピタッ）
  function restText(total, target) {
    const d = target - total;
    if (d === 0) return 'ピタッ！';
    return d > 0 ? `あと${d}` : `${-d}オーバー`;
  }
  function toHalf(s) { return String(s).replace(/[０-９]/g, c => String('０１２３４５６７８９'.indexOf(c))); }
  // 「🎯 ゴール 100　1つの答えの目安 約11」（2巡以上は「3巡の合計でゴール 300」）
  function renderGoalLine(node, withSoFar) {
    clearEl(node);
    const g = S.guide;
    node.appendChild(document.createTextNode(S.totalRounds > 1 ? `🎯 ${S.totalRounds}巡の合計でゴール ` : '🎯 ゴール '));
    node.appendChild(el('b', '', String(S.target)));
    if (g) node.appendChild(document.createTextNode(`　1つの答えの目安 約${g.avg}`));
    // 2巡目以降の出題中は、ここまでの合計も出す（お題選びの手がかり）
    if (withSoFar && S.standings && S.round > 1) {
      const parts = S.activeTeams.map(t => `${t} ${S.standings.teams[t].total}`);
      node.appendChild(el('div', '', `ここまでの合計：${parts.join('・')}`));
    }
  }
  function setSetting(patch) {
    send('setSettings', patch, (res) => { if (res && !res.ok && res.err) toast(res.err); });
  }

  // 誤タップ防止：1回目で武装、2回目で実行
  function armedBtn(btn, armedText, action) {
    let on = false, timer = null, normal = btn.textContent;
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      if (!on) {
        on = true;
        btn.classList.add('armed');
        btn.textContent = armedText;
        clearTimeout(timer);
        timer = setTimeout(reset, 3000);
      } else {
        reset();
        action();
      }
    });
    function reset() {
      on = false;
      clearTimeout(timer);
      btn.classList.remove('armed');
      btn.textContent = normal;
    }
    function setNormal(t) { normal = t; if (!on) btn.textContent = t; }
    return { reset, setNormal };
  }

  function roomUrl() {
    // このページの住所（9qu1.com/100pita/ の下でも、手元の / でも）
    const page = location.origin + location.pathname.replace(/[^/]*$/, '');
    return S ? page + '?r=' + S.code : page;
  }
  function saveSession(code) {
    joinedCode = code;
    sessionStorage.setItem('pt-room', code);
    // 招待URL（?r=XXXX）から入った場合はクエリを消しておく
    if (location.search) history.replaceState(null, '', location.pathname);
  }
  function clearSession() {
    joinedCode = null;
    sessionStorage.removeItem('pt-room');
  }
  function resetToHome() {
    clearSession();
    S = null;
    superseded = false;
    netClear();
    $('hud').classList.add('hide');
    $('host-dc-bar').classList.add('hide');
    $('takeover').classList.add('hide');
    show('scr-home');
  }

  // ---- 通信が切れたときの表示 ----
  // つなぎ直しの瞬間などすぐ戻る切断でちらつかないよう、1.5秒続いたら帯を出す。戻ったら「つながりました」
  let netDownAt = 0;
  let netShown = false;
  let netTimer = null;
  function netDown() {
    if (!joinedCode || superseded || netDownAt) return;
    netDownAt = Date.now();
    netTimer = setTimeout(() => {
      if (!netDownAt || !joinedCode || superseded) return;
      netShown = true;
      $('net-bar').classList.remove('hide');
    }, 1500);
  }
  function netClear() {
    clearTimeout(netTimer);
    const was = netShown;
    netDownAt = 0;
    netShown = false;
    $('net-bar').classList.add('hide');
    return was;
  }
  function netUp() {
    if (netClear()) toast('つながりました！');
  }
  // 切れている間の操作は送らずに知らせる（送信待ちのまま再接続すると、部屋に入り直す前に届いて無視されるため）
  function send(ev, ...args) {
    if (!socket.connected) {
      toast('📡 つながってから、もう一度押してね');
      return false;
    }
    socket.emit(ev, ...args);
    return true;
  }
  // 見た目の確認用: ?netbar=1 で帯を出したままにする
  if (new URLSearchParams(location.search).has('netbar')) $('net-bar').classList.remove('hide');

  // ---- 起動 ----
  $('in-name').value = localStorage.getItem('pt-name') || '';

  // 招待URL（?r=XXXX）で開いたらコードを自動入力
  const inviteCode = new URLSearchParams(location.search).get('r') || '';
  if (/^\d{4}$/.test(inviteCode)) {
    $('in-code').value = inviteCode;
    const b = $('invite-banner');
    b.textContent = `🎉 ルーム${inviteCode}に招待されたよ！ニックネームを入れて「参加する」だけ！`;
    b.classList.remove('hide');
    $('in-name').focus();
  }

  socket.on('connect', () => {
    if (!joinedCode) return;
    socket.emit('rejoin', { pid, code: joinedCode }, (res) => {
      if (res && res.ok) return;
      // ロビー中のリロードなどで席が消えていたら、ふつうのjoinで入り直す
      const name = localStorage.getItem('pt-name');
      if (name) {
        socket.emit('join', { pid, name, code: joinedCode }, (r2) => {
          if (!r2 || !r2.ok) resetToHome();
          else if (r2.spectator) toast('👀 ゲーム進行中だから見学で入ったよ。次のゲームから参加できるよ');
        });
      } else {
        resetToHome();
      }
    });
  });

  socket.on('state', (st) => {
    lastStateAt = Date.now();
    if (S && S.phase === 'lobby' && st.phase !== 'lobby') window.kazoe?.('play'); // 遊ばれた回数
    netUp();
    S = st;
    render();
  });

  socket.on('roomGone', () => {
    lastStateAt = Date.now();
    resetToHome();
    toast('ルームが見つからなかったよ。もう一度つくってね');
  });

  socket.on('kicked', () => {
    resetToHome();
    toast('ホストによってルームから退出になったよ');
  });

  // サーバーから強制切断された＝別のタブ・端末が同じプレイヤーで接続した（タブ複製など）。
  // 黙って奪い返すと2画面が数秒おきに席を取り合ってしまうので、待機画面を出して手動で選ばせる
  socket.on('disconnect', (reason) => {
    if (reason === 'io server disconnect' && joinedCode) {
      superseded = true;
      netClear();
      $('takeover').classList.remove('hide');
      return;
    }
    netDown();
  });
  // リロード直後など、はじめからつながらないとき
  socket.on('connect_error', () => netDown());
  $('btn-retake').addEventListener('click', () => {
    superseded = false;
    $('takeover').classList.add('hide');
    socket.connect();  // 接続すると connect ハンドラが rejoin して席を取り返す
  });
  $('btn-takeover-home').addEventListener('click', () => {
    resetToHome();
    socket.connect();
  });

  // スマホのロック解除・タブ復帰時＋定期的に最新状態をもらい直す
  // （バックグラウンド中に接続が死んでいても数秒で追いつく）
  function requestResync() {
    if (!joinedCode || superseded) return;
    if (!socket.connected) { socket.connect(); return; }  // 再接続の待ち時間を飛ばして即つなぐ
    socket.emit('resync');
    // ウォッチドッグ: 「つながってるつもり」のゾンビ接続対策。
    // resyncを送って2.5秒たっても何も届かなければ、接続を作り直す
    const sentAt = Date.now();
    setTimeout(() => {
      if (joinedCode && !superseded && socket.connected && lastStateAt < sentAt &&
          document.visibilityState === 'visible' && Date.now() - lastRecycleAt > 8000) {
        lastRecycleAt = Date.now();
        socket.disconnect().connect();
      }
    }, 2500);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') requestResync();
  });
  window.addEventListener('focus', requestResync);
  window.addEventListener('online', requestResync);
  setInterval(requestResync, 12000);

  // ---- home ----
  function myName() {
    const name = $('in-name').value.trim().slice(0, 10);
    if (!name) { toast('ニックネームを入力してね'); return null; }
    localStorage.setItem('pt-name', name);
    return name;
  }
  $('btn-create').addEventListener('click', () => {
    const name = myName();
    if (!name) return;
    socket.emit('create', { pid, name }, (res) => {
      if (res && res.ok) saveSession(res.code);
      else toast(res && res.err);
    });
  });
  $('btn-join').addEventListener('click', () => {
    const name = myName();
    if (!name) return;
    const code = $('in-code').value.trim();
    if (code.length !== 4) { toast('4桁のコードを入力してね'); return; }
    socket.emit('join', { pid, name, code }, (res) => {
      if (res && res.ok) {
        saveSession(res.code);
        if (res.spectator) toast('👀 ゲーム進行中だから見学で入ったよ。次のゲームから参加できるよ');
      } else toast(res && res.err);
    });
  });
  $('in-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && $('in-code').value.trim().length === 4) $('btn-join').click();
  });
  $('in-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-join').click(); });

  // ---- 参加URLのコピー・共有 ----
  $('btn-copyurl').addEventListener('click', async () => {
    const url = roomUrl();
    const done = () => toast('参加URLをコピーしたよ！LINEなどに貼ってね');
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(url);
        return done();
      }
    } catch (e) { /* フォールバックへ */ }
    // http（同じWi-Fi内のIPアクセスなど）ではclipboard APIが使えないので旧方式で
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.cssText = 'position:fixed;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); }
    catch (e) { toast('コピーできなかった…上のURLを長押しでコピーしてね'); }
    document.body.removeChild(ta);
  });
  $('btn-share').addEventListener('click', () => {
    if (!S || !navigator.share) return;
    navigator.share({
      title: '100ピタッ‼︎',
      text: `100ピタッ‼︎ であそぼう！ルームコード: ${S.code}`,
      url: roomUrl(),
    }).catch(() => {});
  });

  // ---- lobby ----
  $('btn-start').addEventListener('click', () => {
    send('start', (res) => { if (res && !res.ok) toast(res.err); });
  });
  $('btn-leave').addEventListener('click', () => {
    socket.emit('leaveRoom');
    resetToHome();
  });
  $('btn-claimhost').addEventListener('click', () => send('claimHost'));

  // ---- ゲームの設定（ホストだけが変えられる） ----
  $('goal-minus').addEventListener('click', () => { if (S) setSetting({ target: Math.max(10, S.settings.target - 10) }); });
  $('goal-plus').addEventListener('click', () => { if (S) setSetting({ target: Math.min(999, S.settings.target + 10) }); });
  $('set-target').addEventListener('input', (e) => {
    e.target.value = toHalf(e.target.value).replace(/[^0-9]/g, '').slice(0, 3);
  });
  $('set-target').addEventListener('change', () => {
    if (!S || !S.you.isHost) return;
    const v = parseInt($('set-target').value, 10);
    if (!Number.isInteger(v) || v === S.settings.target) { $('set-target').value = String(S.settings.target); return; }
    if (v < 10 || v > 999) { toast('ゴールは10〜999にしてね'); $('set-target').value = String(S.settings.target); return; }
    setSetting({ target: v });
  });
  $('set-target').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

  // ---- 出題 ----
  const qsubmitArmed = armedBtn($('btn-qsubmit'), '⚠️ もう一度タップで確定！', () => {
    const text = $('in-qtext').value.trim();
    const unit = $('in-qunit').value.trim();
    if (!text) { toast('お題を入力してね'); return; }
    send('submitQuestion', { text, unit }, (res) => {
      if (res && !res.ok && res.err) toast(res.err);
    });
  });

  // ---- 回答 ----
  const asubmitArmed = armedBtn($('btn-asubmit'), '⚠️ もう一度タップで送信！', () => {
    const values = collectValues();
    if (!values) { toast('全問に数字を入力してね'); return; }
    send('submitAnswers', { values }, (res) => {
      if (res && !res.ok && res.err) toast(res.err);
    });
  });
  const forceArmed = armedBtn($('btn-force'), '⚠️ もう一度タップで締め切る！', () => {
    send('forceClose', () => {});
  });

  // 回答待ちの人を退出させるボタン（ホスト用・2度押しで確定。armed状態は再描画に耐えるようMapで持つ）
  const armedKicks = new Map();
  function kickBtn(x) {
    const armed = armedKicks.has(x.pid);
    const b = el('button', 'btn ghost kick-btn' + (armed ? ' armed' : ''),
      armed ? `⚠️ もう一度タップで「${x.name}」を退出` : `✕ 「${x.name}」を退出させる`);
    b.addEventListener('click', () => {
      if (armedKicks.has(x.pid)) {
        clearTimeout(armedKicks.get(x.pid));
        armedKicks.delete(x.pid);
        send('kick', { pid: x.pid });
      } else {
        armedKicks.set(x.pid, setTimeout(() => { armedKicks.delete(x.pid); render(); }, 3000));
        render();
      }
    });
    return b;
  }

  function collectValues() {
    const values = {};
    const inputs = $('a-cards').querySelectorAll('input');
    for (const inp of inputs) {
      if (inp.value === '') return null;
      values[inp.dataset.qid] = parseInt(inp.value, 10);
    }
    return values;
  }

  // ---- 進行 ----
  $('btn-next').addEventListener('click', () => send('next'));
  $('btn-again').addEventListener('click', () => send('again'));
  $('btn-home').addEventListener('click', () => {
    socket.emit('leaveRoom');
    resetToHome();
  });

  // ---- render ----
  function render() {
    if (!S) { show('scr-home'); return; }
    const phaseChanged = S.phase !== lastPhase || S.round !== lastRound;
    if (phaseChanged) {
      qsubmitArmed.reset();
      asubmitArmed.reset();
      forceArmed.reset();
      armedKicks.forEach(t => clearTimeout(t));
      armedKicks.clear();
    }
    lastPhase = S.phase;
    lastRound = S.round;

    // HUD
    const inGame = S.phase !== 'lobby';
    $('hud').classList.toggle('hide', !inGame);
    if (inGame) {
      $('hud-round').textContent = S.phase === 'final' ? 'けっちゃく！' : `第${S.round}巡/${S.totalRounds}`;
      $('hud-phase').textContent = PHASE_LABEL[S.phase] || '';
      const ht = $('hud-team');
      clearEl(ht);
      if (S.you.spectator) {
        ht.appendChild(document.createTextNode('あなた: 👀見学'));
      } else {
        ht.appendChild(document.createTextNode('あなた: '));
        ht.appendChild(teamChip(S.you.teamId));
      }
    }
    $('host-dc-bar').classList.toggle('hide', !(!S.hostConnected && !S.you.isHost && !S.you.spectator));

    switch (S.phase) {
      case 'lobby': renderLobby(); show('scr-lobby'); break;
      case 'questioning': renderQuestion(); show('scr-question'); break;
      case 'answering': renderAnswer(); show('scr-answer'); break;
      case 'result': renderResult(); show('scr-result'); break;
      case 'final': renderFinal(); show('scr-final'); break;
      default: show('scr-home');
    }
  }

  // ---- lobby ----
  function renderLobby() {
    $('lobby-code').textContent = S.code;
    $('lobby-url').textContent = roomUrl();
    $('btn-share').classList.toggle('hide', !navigator.share);
    $('lobby-count').textContent = `${S.players.length}/24人`;
    const wrap = $('lobby-players');
    clearEl(wrap);
    S.players.forEach(p => {
      const row = el('div', 'p-row');
      row.appendChild(teamChip(p.teamId));
      const nm = el('span', 'p-name' + (p.connected ? '' : ' dc'), p.name + (p.you ? '（あなた）' : ''));
      if (p.isHost) nm.appendChild(el('span', 'host-mark', '★'));
      row.appendChild(nm);
      if (!p.connected) row.appendChild(el('span', 'dc-chip', '切断中'));
      if (S.you.isHost) {
        const dots = el('span', 'assign-dots');
        ['A', 'B', 'C', 'D'].forEach(tid => {
          const d = el('button', `dot d-${tid.toLowerCase()}` + (p.teamId === tid ? ' on' : ''), tid);
          d.addEventListener('click', () =>
            send('assignTeam', { pid: p.pid, teamId: p.teamId === tid ? null : tid }));
          dots.appendChild(d);
        });
        row.appendChild(dots);
        if (!p.you) {
          const crown = el('button', 'icon-btn', '👑');
          crown.addEventListener('click', () => send('transferHost', { pid: p.pid }));
          row.appendChild(crown);
          const x = el('button', 'icon-btn', '✕');
          x.addEventListener('click', () => send('kick', { pid: p.pid }));
          row.appendChild(x);
        }
      }
      wrap.appendChild(row);
    });

    // チーム内訳
    const counts = {};
    S.players.forEach(p => { const k = p.teamId || 'none'; counts[k] = (counts[k] || 0) + 1; });
    const hint = $('lobby-team-hint');
    clearEl(hint);
    ['A', 'B', 'C', 'D'].forEach(tid => {
      if (!counts[tid]) return;
      const s = el('span');
      s.appendChild(teamChip(tid));
      s.appendChild(document.createTextNode(` ${counts[tid]}人`));
      hint.appendChild(s);
    });
    if (counts.none) hint.appendChild(el('span', '', `未定 ${counts.none}人`));

    $('lobby-host-tools').classList.toggle('hide', !S.you.isHost);
    if (S.you.isHost) {
      const rw = $('random-btns');
      clearEl(rw);
      [2, 3, 4].forEach(n => {
        const cnt = S.players.length;
        const per = cnt / n;
        const ok = cnt % n === 0 && per >= 2 && per <= 6;
        const b = el('button', 'btn blue', ok ? `${n}チーム（${per}人ずつ）` : `${n}チーム`);
        b.disabled = !ok;
        b.addEventListener('click', () =>
          send('randomTeams', { teamCount: n }, res => { if (res && !res.ok) toast(res.err); }));
        rw.appendChild(b);
      });
    }
    $('btn-start').classList.toggle('hide', !S.you.isHost);
    $('lobby-hint').textContent = S.you.isHost
      ? '2〜4チーム・全チーム同じ人数（2〜6人）で開始できるよ'
      : 'ホストのチーム分けと開始を待っています…';
    renderSettings();
  }

  // ゲームの設定: 巡の数（1〜3）とゴールの数字。ホスト以外は見るだけ
  function renderSettings() {
    const st = S.settings;
    const host = S.you.isHost;
    $('set-owner').textContent = host ? '' : '（ホストが決めるよ）';
    const seg = $('set-rounds');
    const key = `${st.rounds}:${host}`;
    if (seg.dataset.key !== key) {
      seg.dataset.key = key;
      clearEl(seg);
      [1, 2, 3].forEach(n => {
        const b = el('button', n === st.rounds ? 'on' : '', `${n}巡`);
        b.disabled = !host;
        b.addEventListener('click', () => { if (S && n !== S.settings.rounds) setSetting({ rounds: n }); });
        seg.appendChild(b);
      });
    }
    const ti = $('set-target');
    ti.disabled = !host;
    if (document.activeElement !== ti) ti.value = String(st.target);
    $('goal-minus').disabled = !host || st.target <= 10;
    $('goal-plus').disabled = !host || st.target >= 999;

    // 1つの答えの目安（チームが均等に決まっているときだけ出せる）
    const teamIds = ['A', 'B', 'C', 'D'].filter(t => S.players.some(p => p.teamId === t));
    const sizes = teamIds.map(t => S.players.filter(p => p.teamId === t).length);
    const even = teamIds.length >= 2 && S.players.every(p => p.teamId) && new Set(sizes).size === 1;
    const note = $('set-note');
    clearEl(note);
    if (st.rounds === 1) {
      note.appendChild(el('div', '', `1巡で勝負！ チームの合計がゴール${st.target}にいちばん近いチームの勝ち`));
    } else {
      const ex = Math.round(st.target / st.rounds);
      note.appendChild(el('div', '', `${st.rounds}巡ぶんの合計でゴール${st.target}をねらうよ（1巡目の合計が${ex}なら、残りの巡であと${st.target - ex}）`));
    }
    if (even) {
      const count = sizes[0] * teamIds.length * st.rounds;
      const avg = Math.max(1, Math.round(st.target / count));
      note.appendChild(el('div', '', `1つの答えの目安：約${avg}（${sizes[0]}人×${teamIds.length}問×${st.rounds}巡＝${count}個で${st.target}）`));
    } else {
      note.appendChild(el('div', '', 'チームが決まると、1つの答えの目安がここに出るよ'));
    }
  }

  // ---- 出題 ----
  function renderQuestion() {
    const a = S.asking;
    if (!a) return;
    $('q-progress').textContent = `お題を決めよう（${a.num}/${a.total}チームめ）`;
    renderGoalLine($('q-goal'), true);
    $('q-ask').classList.toggle('hide', !S.you.isAsking);
    $('q-wait').classList.toggle('hide', S.you.isAsking);
    const who = a.askerName || '選ばれた人';
    if (S.you.isAsking) {
      // 考える人はチームの中からランダム。その人が切断中のときだけ、同じチームの人が代わりに出せる
      $('q-ask-title').textContent = S.you.isAsker
        ? `🎲 あなたがお題を考える番！（${TEAMS[a.teamId].name}）`
        : `🎲 ${who}さんが切断中なので、代わりに出してOK（${TEAMS[a.teamId].name}）`;
      $('q-ask-note').textContent = S.guide
        ? `チームの中からランダムで選ばれたよ。1つの答えが約${S.guide.avg}になりそうなお題がちょうどいい（「0」や「20以上」が多いとペナルティ）`
        : 'チームの中からランダムで選ばれたよ';
      const key = `${S.gameNo}_${S.round}_${a.teamId}`;
      if (key !== askKey) {
        askKey = key;
        $('in-qtext').value = '';
        $('in-qunit').value = '';
      }
    } else {
      const mine = !S.you.spectator && S.you.teamId === a.teamId;
      $('q-wait-text').textContent = mine
        ? `🎲 ${who}さん（あなたのチーム）がお題を考え中…`
        : `${TEAMS[a.teamId].name}の${who}さんがお題を考え中…`;
    }
    const listKey = S.gameNo + ':' + S.round + ':' + S.questions.map(q => q.id).join('|');
    if (listKey !== qListKey) {
      qListKey = listKey;
      const wrap = $('q-list');
      clearEl(wrap);
      if (S.questions.length === 0) wrap.appendChild(el('div', 'small', 'まだないよ。そろったら全員いっせいに回答するよ'));
      S.questions.forEach(q => {
        const c = el('div', 'q-card');
        c.appendChild(el('span', 'q-order', `第${q.order}問`));
        c.appendChild(teamChip(q.teamId));
        const t = el('span', 'q-text', q.text);
        if (q.unit) t.appendChild(el('span', 'q-unit', `（${q.unit}）`));
        c.appendChild(t);
        wrap.appendChild(c);
      });
    }
  }

  // ---- 回答 ----
  function threshold() { return S.activeTeams.length; }

  function buildAnswerForm() {
    const key = S.gameNo + ':' + S.round + ':' + S.questions.map(q => q.id).join('|');
    if (key === answerKey) return;
    answerKey = key;
    const wrap = $('a-cards');
    clearEl(wrap);
    S.questions.forEach(q => {
      const card = el('div', 'a-card');
      const head = el('div', 'a-q-head');
      head.appendChild(el('span', 'a-q-order', `第${q.order}問`));
      head.appendChild(teamChip(q.teamId));
      head.appendChild(el('span', 'a-q-order', `${TEAMS[q.teamId].name}のお題`));
      card.appendChild(head);
      card.appendChild(el('div', 'a-q-text', q.text));
      const row = el('div', 'a-input-row');
      const inp = el('input');
      inp.type = 'text';
      inp.inputMode = 'numeric';
      inp.maxLength = 3;
      inp.placeholder = '?';
      inp.autocomplete = 'off';
      inp.dataset.qid = q.id;
      const warn = el('div', 'a-warn', '');
      inp.addEventListener('input', () => {
        inp.value = inp.value
          .replace(/[０-９]/g, c => String('０１２３４５６７８９'.indexOf(c)))
          .replace(/[^0-9]/g, '')
          .slice(0, 3);
        updateWarn(inp, warn);
        updateSubmitBtn();
      });
      row.appendChild(inp);
      if (q.unit) row.appendChild(el('span', 'a-unit', q.unit));
      card.appendChild(row);
      card.appendChild(warn);
      wrap.appendChild(card);
    });
    updateSubmitBtn();
  }

  function updateWarn(inp, warn) {
    if (inp.value === '') { warn.textContent = ''; return; }
    const v = parseInt(inp.value, 10);
    if (v === 0) warn.textContent = `⚠️「0」が${threshold()}人集まると出題チームに+20（入力はOK）`;
    else if (v >= 20) warn.textContent = `⚠️「20以上」が${threshold()}人集まると出題チームに+20（入力はOK）`;
    else warn.textContent = '';
  }

  function updateSubmitBtn() {
    const inputs = $('a-cards').querySelectorAll('input');
    let filled = 0;
    inputs.forEach(i => { if (i.value !== '') filled++; });
    $('btn-asubmit').disabled = filled < inputs.length || inputs.length === 0;
    asubmitArmed.setNormal(filled < inputs.length ? `回答を送信する（あと${inputs.length - filled}問）` : '回答を送信する');
  }

  function renderAnswer() {
    const sub = S.answering;
    if (!sub) return;
    renderGoalLine($('a-goal'), false);
    const spec = S.you.spectator;
    $('a-spec').classList.toggle('hide', !spec);
    $('a-form').classList.toggle('hide', spec || S.you.submitted);
    $('a-done').classList.toggle('hide', spec || !S.you.submitted);
    if (spec) {
      $('a-spec-progress').textContent = `送信済み ${sub.submittedCount}/${sub.total}人`;
      const key = 'spec:' + S.gameNo + ':' + S.round;
      if (key !== recapKey) {
        recapKey = key;
        const wrap = $('a-spec-qs');
        clearEl(wrap);
        S.questions.forEach(q => {
          const c = el('div', 'q-card');
          c.appendChild(el('span', 'q-order', `第${q.order}問`));
          c.appendChild(teamChip(q.teamId));
          const t = el('span', 'q-text', q.text);
          if (q.unit) t.appendChild(el('span', 'q-unit', `（${q.unit}）`));
          c.appendChild(t);
          wrap.appendChild(c);
        });
      }
    } else if (!S.you.submitted) {
      buildAnswerForm();
    } else {
      $('a-progress').textContent = `送信済み ${sub.submittedCount}/${sub.total}人`;
      $('a-pending').textContent = sub.pending.length
        ? `まだの人: ${sub.pending.map(x => x.name).join('、')}`
        : 'まもなく結果発表！';
      const key = 'recap:' + S.gameNo + ':' + S.round;
      if (key !== recapKey && S.you.myValues) {
        recapKey = key;
        const wrap = $('a-recap');
        clearEl(wrap);
        S.questions.forEach(q => {
          const row = el('div', 'recap-row');
          row.appendChild(teamChip(q.teamId));
          row.appendChild(el('span', '', q.text));
          row.appendChild(el('span', 'a-num', String(S.you.myValues[q.id]) + (q.unit || '')));
          wrap.appendChild(row);
        });
      }
    }
    const showForce = S.you.isHost && sub.pending.length > 0;
    $('btn-force').classList.toggle('hide', !showForce);
    if (showForce) forceArmed.setNormal(`⏱ 回答を締め切る（未回答${sub.pending.length}人は集計外になるよ）`);
    // ホストは来ない人を個別に退出させられる
    const kicks = $('a-kicks');
    clearEl(kicks);
    if (S.you.isHost && sub.pending.length) {
      const myPid = (S.players.find(q => q.you) || {}).pid;
      sub.pending.filter(x => x.pid !== myPid).forEach(x => kicks.appendChild(kickBtn(x)));
    }
  }

  // ---- 結果 ----
  function countUp(numEl, target) {
    if (target <= 0) { numEl.textContent = String(target); return; }
    const steps = 18;
    let i = 0;
    const t = setInterval(() => {
      i++;
      numEl.textContent = String(Math.round(target * i / steps));
      if (i >= steps) clearInterval(t);
    }, 32);
    revealTimers.push(t);
  }

  function renderResult() {
    const r = S.result;
    if (!r) return;
    const key = S.code + ':' + S.gameNo + ':' + r.round;
    if (key !== resultKey) {
      resultKey = key;
      revealTimers.forEach(t => { clearTimeout(t); clearInterval(t); });
      revealTimers = [];
      buildResultDom(r);
    }
    $('btn-next').classList.toggle('hide', !S.you.isHost);
    $('btn-next').textContent = S.isLastRound ? '🏆 最終結果へ →' : `第${S.round + 1}巡へ →`;
    $('r-note').textContent = S.you.isHost ? '' : 'ホストが進めてくれるよ';
    // 1巡のときは上のカードと同じ内容なので出さない
    const multi = S.totalRounds > 1;
    $('r-standings-panel').classList.toggle('hide', !multi || !S.standings);
    if (multi && S.standings) {
      $('r-standings-lbl').textContent = r.isFinal
        ? `最終成績（${S.totalRounds}巡の合計とゴール${S.target}の差）`
        : `ここまでの合計（ゴール ${S.target}）`;
      renderStandings($('r-standings'), S.standings, r.isFinal);
    }
    spectatorLine('r-spectators');
  }

  function spectatorLine(id) {
    const names = (S.spectators || []).map(x => x.name).join('、');
    $(id).textContent = names ? `👀 見学: ${names}（次のゲームから参加できるよ）` : '';
  }

  function buildResultDom(r) {
    const multi = r.rounds > 1;
    const final = r.isFinal;
    $('r-title').textContent = multi ? `第${r.round}巡 けっか発表！` : 'けっか発表！';
    const goal = $('r-goal');
    clearEl(goal);
    goal.appendChild(document.createTextNode(multi ? `🎯 ${r.rounds}巡の合計でゴール ` : '🎯 ゴール '));
    goal.appendChild(el('b', '', String(r.target)));
    if (multi && !final) goal.appendChild(document.createTextNode(`（のこり${r.rounds - r.round}巡）`));
    const wrap = $('r-cards');
    clearEl(wrap);
    // 最後の巡（1巡なら毎回）は順位つき。途中の巡は順位を出さず、ここまでの合計とゴールまでの残りを出す
    const entries = Object.entries(r.teams).sort(final
      ? (a, b) => a[1].rank - b[1].rank || a[0].localeCompare(b[0])
      : (a, b) => a[0].localeCompare(b[0]));

    const cards = entries.map(([tid, t]) => {
      const card = el('div', 'r-card reveal-pending' + (final && t.rank === 1 ? ' first' : ''));
      const head = el('div', 'r-head');
      if (final) head.appendChild(el('span', 'rank-badge', t.rank === 1 ? '🥇1位' : `${t.rank}位`));
      head.appendChild(teamChip(tid));
      head.appendChild(el('span', 'r-teamname', TEAMS[tid].name));
      head.appendChild(el('span', 'r-members', membersOf(tid)));
      card.appendChild(head);

      const shown = final ? t.cum : t.total;
      const totalRow = el('div', 'r-total-row');
      const num = el('span', 'r-total', '0');
      totalRow.appendChild(num);
      totalRow.appendChild(el('span', 'r-total-lbl', final ? (multi ? `${r.rounds}巡の合計` : '合計') : 'この巡'));
      if (final) {
        if (t.diff === 0) totalRow.appendChild(el('span', 'pita-stamp', '💯ピタッ‼︎'));
        else totalRow.appendChild(el('span', 'r-diff', `差 ${t.diff}（${t.cum > r.target ? 'オーバー' : 'たりない'}）`));
      }
      card.appendChild(totalRow);

      if (final && multi) {
        const rs = ((S.standings && S.standings.teams[tid]) ? S.standings.teams[tid].rounds : []).filter(x => x !== null);
        card.appendChild(el('div', 'r-breakdown', rs.map((v, i) => `${i + 1}巡 ${v}`).join(' ＋ ')));
      }
      if (!final) {
        const cum = el('div', 'r-cum');
        cum.appendChild(document.createTextNode(`ここまでの合計 ${t.cum}　`));
        cum.appendChild(el('span', 'rest', restText(t.cum, r.target)));
        card.appendChild(cum);
      }
      let bd = `${multi ? 'この巡の' : ''}回答合計 ${t.rawSum}`;
      if (t.penalties.length) bd += ` ＋ ペナルティ ${t.penalties.length * 20}`;
      card.appendChild(el('div', 'r-breakdown', bd));
      t.penalties.forEach(pen => {
        const label = pen.kind === 'zero' ? '「0」' : '「20以上」';
        card.appendChild(el('div', 'r-pen', `⚠️ +20：お題「${pen.text}」に${label}が${pen.count}人`));
      });
      wrap.appendChild(card);
      return { card, num, total: shown };
    });

    // 発表: 最後の巡はビリから順に、途中の巡はチーム順にオープン
    const revealOrder = final ? cards.slice().reverse() : cards;
    revealOrder.forEach((c, i) => {
      const timer = setTimeout(() => {
        c.card.classList.remove('reveal-pending');
        countUp(c.num, c.total);
      }, 500 + i * 900);
      revealTimers.push(timer);
    });

    // みんなの回答
    const aw = $('r-answers');
    clearEl(aw);
    r.questions.forEach(q => {
      const det = el('details');
      det.appendChild(el('summary', '', `第${q.order}問：${q.text}` + (q.unit ? `（${q.unit}）` : '')));
      det.appendChild(el('div', 'ans-q-meta',
        `出題: ${TEAMS[q.teamId].name} ／ 「0」${q.zeroCount}人・「20以上」${q.overCount}人（${r.threshold}人でペナルティ）`));
      const grid = el('div', 'ans-grid');
      (r.answers[q.id] || [])
        .slice()
        .sort((x, y) => x.teamId.localeCompare(y.teamId))
        .forEach(a => {
          const chip = el('span', 'ans-chip');
          chip.appendChild(teamChip(a.teamId));
          chip.appendChild(el('span', '', a.name));
          chip.appendChild(el('span', 'a-num' + ((a.value === 0 || a.value >= 20) ? ' flag' : ''), String(a.value)));
          grid.appendChild(chip);
        });
      det.appendChild(grid);
      aw.appendChild(det);
    });
    $('r-missing').textContent = r.missing.length ? `未回答（集計外）: ${r.missing.join('、')}` : '';
  }

  // 巡ごとの合計と、全巡の合計。最後の巡は順位とゴールとの差、途中はゴールまでの残り
  function renderStandings(wrap, st, final) {
    clearEl(wrap);
    const entries = Object.entries(st.teams).sort(final
      ? (a, b) => a[1].rank - b[1].rank || a[0].localeCompare(b[0])
      : (a, b) => a[0].localeCompare(b[0]));
    entries.forEach(([tid, t]) => {
      const row = el('div', 'stand-row');
      if (final) row.appendChild(el('span', '', `${t.rank}位`));
      row.appendChild(teamChip(tid));
      row.appendChild(el('span', '', TEAMS[tid].name));
      const rounds = t.rounds
        .map((v, i) => v === null ? null : `${i + 1}巡:${v}`)
        .filter(x => x !== null)
        .join(' ');
      row.appendChild(el('span', 'stand-rounds', rounds));
      const right = el('span', 'stand-diff', String(t.total));
      right.appendChild(el('span', 'stand-rest', final ? `差 ${t.diff}` : restText(t.total, st.target)));
      row.appendChild(right);
      wrap.appendChild(row);
    });
  }

  // ---- 最終結果 ----
  function renderFinal() {
    const f = S.standings;
    if (!f) return;
    const key = S.code + ':' + S.gameNo + ':final:' + S.players.map(p => p.pid).join(',');
    if (key !== finalKey) {
      finalKey = key;
      const multi = f.rounds > 1;
      $('f-lbl').textContent = `最終成績（ゴール${f.target}との差が小さいほど上）`;
      const winners = Object.entries(f.teams).filter(([, t]) => t.rank === 1);
      const fw = $('f-winner');
      clearEl(fw);
      winners.forEach(([tid, t]) => {
        const chip = el('div', 'f-winner-chip');
        chip.appendChild(teamChip(tid, true));
        chip.appendChild(el('span', '', TEAMS[tid].name));
        const dv = el('span', 'f-diff', String(t.diff));
        dv.appendChild(el('span', 'u', ' 差'));
        chip.appendChild(dv);
        fw.appendChild(chip);
        fw.appendChild(el('div', 'f-members', membersOf(tid)));
        fw.appendChild(el('div', 'f-goal', `${multi ? `${f.rounds}巡の合計` : '合計'} ${t.total} ／ ゴール ${f.target}（${restText(t.total, f.target)}）`));
      });

      const wrap = $('f-standings');
      clearEl(wrap);
      const medals = { 1: '🥇', 2: '🥈', 3: '🥉' };
      Object.entries(f.teams)
        .sort((a, b) => a[1].rank - b[1].rank || a[0].localeCompare(b[0]))
        .forEach(([tid, t]) => {
          const row = el('div', 'f-row' + (t.rank === 1 ? ' first' : ''));
          row.appendChild(el('span', 'f-rank', medals[t.rank] || `${t.rank}位`));
          row.appendChild(teamChip(tid));
          const info = el('div', 'f-info');
          info.appendChild(el('div', 'f-teamname', TEAMS[tid].name));
          info.appendChild(el('div', 'f-sub', membersOf(tid)));
          const rs = t.rounds.filter(v => v !== null);
          const line = el('div', 'f-sub');
          line.appendChild(el('span', 'f-sum', multi ? `${rs.join('＋')}＝${t.total}` : `合計 ${t.total}`));
          info.appendChild(line);
          row.appendChild(info);
          const dv = el('span', 'f-diff', String(t.diff));
          dv.appendChild(el('span', 'u', ' 差'));
          row.appendChild(dv);
          wrap.appendChild(row);
        });
    }
    $('btn-again').classList.toggle('hide', !S.you.isHost);
    spectatorLine('f-spectators');
  }

  show('scr-home');
})();
