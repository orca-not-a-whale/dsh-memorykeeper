// dsh-memorykeeper · client —— 侧栏「记忆管家」入口 + 主面板（只读仪表盘）
window.__ModuleLoader__.load({
  id: 'dsh-memorykeeper',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const TXT = 'var(--dsw-alias-label-primary, #1f2329)';
    const SUB = 'var(--dsw-alias-label-secondary, #6b7280)';
    const LINE = 'var(--dsw-alias-border-l1, #e3e6eb)';
    const CARD = 'var(--dsw-alias-bg-layer-1, #ffffff)';
    const BG = 'var(--dsw-alias-bg-base, #f5f6f8)';
    const BLUE = '#2f6feb';
    const AMBER = '#d97706';

    const num = (n) => (n == null || Number.isNaN(Number(n)) ? '—' : Number(n).toLocaleString('zh-CN'));
    const pad = (n) => String(n).padStart(2, '0');
    const clock = (ts) => { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
    const clockShort = (ts) => { const d = new Date(ts); return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); };
    const secs = (ms) => (ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s');
    const bytes = (n) => {
      if (n == null) return '—';
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      return (n / 1048576).toFixed(1) + ' MB';
    };

    // 颜色只作语义反馈；到 70% 不是报警。85% 以上才转红。
    const levelColor = (p) => (p >= 85 ? '#dc2626' : p >= 70 ? AMBER : '#16a34a');
    const levelWord = (p) => (p >= 70 ? '上下文准备压缩' : '正常');
    const levelNote = (p) => (p >= 85 ? '已到 85%：该收尾了，可以先 snapshot 留个底。' : p >= 70 ? '到 70% 了：准备压缩上下文，不是报警。' : '还有余量，不自动压缩。');
    const tabStyle = (active) => ({ border: '1px solid ' + (active ? BLUE : LINE), background: active ? BLUE : 'transparent', color: active ? '#fff' : TXT, padding: '6px 12px', borderRadius: 999, cursor: 'pointer', fontSize: 12.5, fontWeight: active ? 600 : 400 });

    const CSS = '@keyframes mk-roll{from{transform:translateY(5px);opacity:.35}to{transform:translateY(0);opacity:1}}' +
      '.mk-num{display:inline-block;animation:mk-roll 280ms ease}' +
      '@media(max-width:1000px){.mk-grid{grid-template-columns:1fr!important}.mk-grid>section{grid-column:auto!important}}' +
      'details>summary{cursor:pointer;user-select:none}';

    function Icon(props) {
      const paths = {
        water: ['M10 2.8c2.6 3.3 4.7 5.8 4.7 8.3a4.7 4.7 0 0 1-9.4 0c0-2.5 2.1-5 4.7-8.3Z'],
        archive: ['M3 6.5h14v10H3z', 'M2.5 3.5h15v3h-15z', 'M8 10h4'],
        trend: ['M3 15l4-4 3 2 5-6'],
        hits: ['M9 3.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z', 'M13.3 13.3L17 17'],
        core: ['M10 17s-6-3.8-6-8.2A3.5 3.5 0 0 1 10 6a3.5 3.5 0 0 1 6 2.8C16 13.2 10 17 10 17Z'],
        summary: ['M5 3h7l3 3v11H5z', 'M8 9h4', 'M8 12h4'],
        memoir: ['M4 4h5a2 2 0 0 1 2 2v11a2 2 0 0 0-2-2H4z', 'M16 4h-5a2 2 0 0 0-2 2v11a2 2 0 0 1 2-2h5z'],
      };
      const size = props.size || 15;
      return h('svg', { viewBox: '0 0 20 20', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { flex: '0 0 auto', display: 'block' } },
        (paths[props.name] || []).map((d, i) => h('path', { key: i, d: d })));
    }

    function Card(props) {
      const base = { border: '1px solid ' + LINE, borderRadius: 14, padding: '14px 18px', minWidth: 0, display: 'flex', flexDirection: 'column', boxSizing: 'border-box' };
      if (props.main) {
        base.background = CARD;
        base.borderTop = '3px solid ' + (props.accent || BLUE);
        base.boxShadow = '0 1px 2px rgba(0,0,0,0.04)';
      } else {
        base.background = 'transparent';
      }
      if (props.style) Object.assign(base, props.style);
      return h('section', { style: base },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, letterSpacing: 0.5, color: SUB, fontWeight: 600, marginBottom: 10 } },
          h('span', { style: { display: 'inline-flex', color: props.accent || SUB } }, h(Icon, { name: props.icon, size: 15 })),
          props.title),
        h('div', { style: { flex: 1, minHeight: 0 } }, props.children));
    }

    function KV(props) {
      return h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderBottom: '1px dashed ' + LINE } },
        h('span', { style: { fontSize: 12.5, color: SUB, whiteSpace: 'nowrap' } }, props.k),
        h('span', { key: String(props.v), className: 'mk-num', style: { fontSize: 13, fontWeight: props.strong ? 600 : 500, textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontFeatureSettings: '"tnum" 1' } }, props.v));
    }

    function Empty(props) {
      return h('div', { style: { color: SUB, fontSize: 13, padding: '14px 0' } }, props.children || '暂无数据');
    }

    function Ring(props) {
      const pct = props.pct;
      const R = 52, W = 10, C = 2 * Math.PI * R;
      const clamped = Math.max(0, Math.min(100, pct));
      const col = levelColor(pct);
      const pt = (p, r) => { const a = (p / 100 * 360 - 90) * Math.PI / 180; return [60 + Math.cos(a) * r, 60 + Math.sin(a) * r]; };
      const tick = (p) => {
        const a = pt(p, R - W / 2 - 1), b = pt(p, R + W / 2 + 1), t = pt(p, R + W / 2 + 11);
        return h(React.Fragment, { key: 't' + p },
          h('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], stroke: TXT, strokeOpacity: 0.55, strokeWidth: 2 }),
          h('text', { x: t[0], y: t[1], textAnchor: 'middle', dominantBaseline: 'middle', fontSize: 7.5, fill: SUB }, String(p)));
      };
      return h('div', { style: { position: 'relative', width: 168, height: 168, flex: '0 0 auto' } },
        h('svg', { viewBox: '0 0 120 120', style: { display: 'block', width: '100%', height: '100%', overflow: 'visible' } },
          h('circle', { cx: 60, cy: 60, r: R, fill: 'none', stroke: 'rgba(90,100,115,0.28)', strokeWidth: W }),
          h('circle', { cx: 60, cy: 60, r: R, fill: 'none', stroke: col, strokeWidth: W, strokeLinecap: 'round', strokeDasharray: (C * clamped / 100) + ' ' + C, transform: 'rotate(-90 60 60)', style: { transition: 'stroke-dasharray 300ms ease, stroke 300ms ease' } }),
          tick(70), tick(85)),
        h('div', { style: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' } },
          h('div', { className: 'mk-num', key: pct.toFixed(1), style: { fontSize: 30, fontWeight: 650, lineHeight: 1.05 } }, pct.toFixed(1) + '%'),
          h('div', { style: { fontSize: 11.5, color: SUB, marginTop: 4 } }, '上下文已用')));
    }

    function Trend(props) {
      const rows = props.rows || [];
      const maxAdded = Math.max(1, ...rows.map((r) => r.added || 0));
      const maxHits = Math.max(1, ...rows.map((r) => r.hits || 0));
      const barH = 86;
      const totalAdded = rows.reduce((s, r) => s + (r.added || 0), 0);
      const totalHits = rows.reduce((s, r) => s + (r.hits || 0), 0);
      return h('div', null,
        h('div', { style: { display: 'flex', gap: 14, alignItems: 'center', fontSize: 11.5, color: SUB, marginBottom: 8, flexWrap: 'wrap' } },
          h('span', null, h('span', { style: { display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: BLUE, marginRight: 5 } }), '新增条数'),
          h('span', null, h('span', { style: { display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: AMBER, marginRight: 5 } }), '命中次数'),
          h('span', { style: { marginLeft: 'auto', fontVariantNumeric: 'tabular-nums' } }, '7 日合计 ' + num(totalAdded) + ' 新增 · ' + num(totalHits) + ' 命中')),
        h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 8 } },
          rows.map((r) => h('div', { key: r.date, style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center' } },
            h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 4, height: barH } },
              h('div', { title: r.date + ' 新增 ' + num(r.added), style: { width: 10, minHeight: 2, height: Math.max(2, Math.round((r.added || 0) / maxAdded * barH)) + 'px', background: BLUE, borderRadius: '3px 3px 0 0', transition: 'height 300ms ease' } }),
              h('div', { title: r.date + ' 命中 ' + num(r.hits), style: { width: 10, minHeight: 2, height: Math.max(2, Math.round((r.hits || 0) / maxHits * barH)) + 'px', background: AMBER, borderRadius: '3px 3px 0 0', transition: 'height 300ms ease' } })),
            h('div', { style: { fontSize: 11, color: SUB, marginTop: 4, fontVariantNumeric: 'tabular-nums' } }, r.label)))));
    }

    function HealthLight(props) {
      const x = props.health || {};
      const ok = x.ok === true;
      const label = ok ? 'WAL · 完整性 ok' : (x.integrity ? ('健康 ' + x.integrity + ' · WAL ' + (x.wal || '?')) : '健康检查中');
      return h('div', { title: 'SQLite journal_mode 与 integrity_check', style: { display: 'flex', alignItems: 'center', gap: 7, padding: '5px 10px', border: '1px solid ' + (ok ? 'rgba(22,163,74,.35)' : 'rgba(220,38,38,.4)'), borderRadius: 999, fontSize: 12, color: ok ? '#15803d' : '#b91c1c', background: ok ? 'rgba(22,163,74,.08)' : 'rgba(220,38,38,.07)', whiteSpace: 'nowrap' } },
        h('span', { style: { display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: ok ? '#16a34a' : '#dc2626' } }), label);
    }

    function MemoryListView(props) {
      const kind = props.kind;
      const [data, setData] = useState(null);
      const [error, setError] = useState('');
      const [readAt, setReadAt] = useState('');
      const [editingId, setEditingId] = useState(null);
      const [editText, setEditText] = useState('');
      const [busy, setBusy] = useState(false);
      const [notice, setNotice] = useState('');
      const load = useCallback(async () => {
        try {
          const r = await fetch('/memory-panel/view?kind=' + encodeURIComponent(kind), { cache: 'no-store' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          setData(await r.json());
          setError('');
          setReadAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
        } catch (e) { setError(String((e && e.message) || e)); }
      }, [kind]);
      useEffect(() => { setData(null); setError(''); load(); }, [load]);

      const title = kind === 'core' ? '核心记忆' : kind === 'summaries' ? '压缩摘要' : '回忆录';
      const icon = kind === 'core' ? 'core' : kind === 'summaries' ? 'summary' : 'memoir';
      const sub = kind === 'core'
        ? 'pin 在这里的长期事实与底线 · 只在新会话 / wake 恢复包带入一次'
        : kind === 'summaries'
          ? 'DSH 压缩时自动落档的摘要 · 原样保存'
          : '自己觉得最重要的事 · 正式稿与未生效草稿';
      const items = data ? (data.items || []) : [];
      const btn = (danger) => ({ border: '1px solid ' + (danger ? 'rgba(220,38,38,.45)' : LINE), background: 'transparent', color: danger ? '#b91c1c' : TXT, padding: '3px 9px', borderRadius: 7, cursor: busy ? 'not-allowed' : 'pointer', fontSize: 11.5, opacity: busy ? 0.6 : 1 });

      // 每次都先取一张一次性凭证，再拿同一份正文提交；改过字再保存就会重新取，凭证只留在闭包里。
      const saveEdit = async (it) => {
        const text = editText.trim();
        if (!text) { setNotice('正文不能为空。'); return; }
        setBusy(true); setNotice('');
        try {
          const tr = await fetch('/memory-panel/confirm-token', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              kind: kind === 'core' ? 'core' : 'summary',
              action: kind === 'core' ? 'update' : 'edit',
              id: it.id,
              payload: text,
            }),
          });
          const tj = await tr.json().catch(() => ({ ok: false, error: 'HTTP ' + tr.status }));
          if (!tj.ok) throw new Error(tj.error || ('HTTP ' + tr.status));
          const ur = await fetch(kind === 'core' ? '/memory-panel/core' : '/memory-panel/summary', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: kind === 'core' ? 'update' : 'edit', id: it.id, text, token: tj.token }),
          });
          const uj = await ur.json().catch(() => ({ ok: false, error: 'HTTP ' + ur.status }));
          if (!uj.ok) {
            if (ur.status === 409) throw new Error('确认已失效，请重新确认。');
            if (ur.status === 404) throw new Error('这条记忆已经不存在了，重新读取后再试。');
            if (ur.status === 400) throw new Error('请求参数不对：' + (uj.error || ''));
            if (ur.status === 500) throw new Error('服务端写入失败，稍后再试。');
            throw new Error(uj.error || ('HTTP ' + ur.status));
          }
          setEditingId(null); setEditText('');
          await load();
        } catch (e) { setNotice(String((e && e.message) || e)); }
        finally { setBusy(false); }
      };

      const editor = (it) => h('div', { style: { marginTop: 8 } },
        h('textarea', {
          value: editText, onChange: (e) => setEditText(e.target.value), rows: 4,
          style: { width: '100%', boxSizing: 'border-box', padding: '8px 10px', border: '1px solid ' + LINE, borderRadius: 8, fontSize: 13, lineHeight: 1.7, background: 'transparent', color: TXT, resize: 'vertical', fontFamily: 'inherit' },
        }),
        h('div', { style: { display: 'flex', gap: 6, marginTop: 6, alignItems: 'center', flexWrap: 'wrap' } },
          h('button', { onClick: () => saveEdit(it), disabled: busy, style: btn(false) }, busy ? '保存中…' : '保存'),
          h('button', { onClick: () => { setEditingId(null); setEditText(''); setNotice(''); }, style: btn(false) }, '取消'),
          h('span', { style: { fontSize: 11.5, color: SUB } }, '保存会先取一次性凭证；改过字再保存会重新取。')));

      let body;
      if (!data) body = h(Empty, null, error ? '读取失败：' + error : '读取中…');
      else if (kind === 'core') body = items.length
        ? items.map((it) => h('article', { key: it.id, style: { padding: '10px 0', borderBottom: '1px dashed ' + LINE } },
            h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 11.5, color: SUB, marginBottom: 4 } },
              '#' + it.id + ' · ' + it.time + (it.tags ? ' · ' + it.tags : '') + (it.session ? ' · ' + it.session : '')),
            h('div', { style: { fontSize: 13.5, lineHeight: 1.85, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, it.text),
            editingId === it.id
              ? editor(it)
              : h('div', { style: { marginTop: 6 } },
                  h('button', { onClick: () => { setEditingId(it.id); setEditText(it.text || ''); setNotice(''); }, style: btn(false) }, '编辑'))))
        : h(Empty, null, '还没有核心记忆。');
      else if (kind === 'summaries') body = items.length
        ? items.map((it, i) => h('details', { key: it.id, open: i === 0, style: { padding: '8px 0', borderBottom: '1px dashed ' + LINE } },
            h('summary', { style: { fontSize: 12.5, color: SUB } },
              '#' + it.id + ' · ' + it.time + ' · seq ' + it.seq + ' · ' + num(it.shadowedTokens) + ' tokens' + (it.session ? ' · ' + it.session : '')),
            h('div', { style: { whiteSpace: 'pre-wrap', fontSize: 13, lineHeight: 1.85, marginTop: 8, overflowWrap: 'anywhere' } }, it.text),
            editingId === it.id
              ? editor(it)
              : h('div', { style: { marginTop: 6 } },
                  h('button', { onClick: () => { setEditingId(it.id); setEditText(it.text || ''); setNotice(''); }, style: btn(false) }, '编辑'))))
        : h(Empty, null, '还没有压缩摘要。DSH 下次压缩（compaction/summary）时会自动落档。');
      else {
        body = h('div', null,
          items.length
            ? items.map((it, i) => h('article', { key: i, style: { padding: '10px 0', borderBottom: '1px dashed ' + LINE } },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 11.5, color: SUB, marginBottom: 6 } },
                  h('span', null, it.at + (it.pinned ? ' · pinned' : '')),
                  h('span', null, it.complete ? '三段齐' : '待补')),
                [['发生了什么', it.event], ['当时状态', it.state], ['当时怎么想', it.felt], ['后来怎么看', it.later]].map((pair, j) =>
                  h('div', { key: j, style: { marginBottom: 4 } },
                    h('div', { style: { fontSize: 11.5, color: SUB } }, pair[0] + '：'),
                    h('div', { style: { fontSize: 13.5, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, pair[1] || '（待补）')))))
            : h(Empty, null, '还没有正式回忆录。'),
          data.draft ? h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px solid ' + LINE } },
            h('div', { style: { fontSize: 12, color: SUB, marginBottom: 6 } }, '草稿（未生效，等梵确认）'),
            h('pre', { style: { whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 12.5, lineHeight: 1.7, background: 'rgba(127,127,127,.07)', borderRadius: 10, padding: '12px', margin: 0, overflowWrap: 'anywhere' } }, data.draft)) : null);
      }

      return h(Card, { title: title, icon: icon, main: true, accent: BLUE },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, marginBottom: 6, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 12, color: SUB } }, sub + (data ? ' · ' + num(items.length) + ' 条' : '') + (readAt ? ' · 读于 ' + readAt : '')),
          h('button', { onClick: load, style: { border: '1px solid ' + LINE, background: 'transparent', color: TXT, padding: '4px 9px', borderRadius: 8, cursor: 'pointer', fontSize: 11.5 } }, '重新读取')),
        notice ? h('div', { style: { fontSize: 12.5, color: '#b91c1c', marginBottom: 8, lineHeight: 1.7 } }, notice) : null,
        body);
    }

    function PrefView() {
      const [data, setData] = useState(null);
      const [err, setErr] = useState('');
      const [busy, setBusy] = useState('');
      const [draft, setDraft] = useState('');
      const [scope, setScope] = useState('workspace');

      const callPref = useCallback(async (payload) => {
        const r = await fetch('/memory-panel/pref', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const j = await r.json().catch(() => ({ ok: false, error: 'HTTP ' + r.status }));
        if (!j.ok) throw new Error(j.error || ('HTTP ' + r.status));
        return j;
      }, []);

      const load = useCallback(async () => {
        try { setData(await callPref({ action: 'list' })); setErr(''); }
        catch (e) { setErr(String((e && e.message) || e)); }
      }, [callPref]);

      useEffect(() => { load(); }, [load]);

      // 除 list / add 外都要先取一次性凭证，再拿同一份参数提交；凭证只存在闭包里，不落任何持久存储。
      const FREE = ['list', 'add'];
      const issueToken = useCallback(async (payload) => {
        const r = await fetch('/memory-panel/confirm-token', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'pref',
            action: payload.action,
            id: payload.id,
            text: payload.text,
            scope: payload.scope,
            workspaceId: payload.workspaceId,
            pin: payload.pin,
            enabled: payload.enabled,
          }),
        });
        const j = await r.json().catch(() => ({ ok: false, error: 'HTTP ' + r.status }));
        if (!j.ok) throw new Error(j.error || ('HTTP ' + r.status));
        return j.token;
      }, []);

      const run = useCallback(async (payload) => {
        setBusy(payload.action + ':' + (payload.id == null ? '' : payload.id));
        setErr('');
        try {
          if (FREE.includes(payload.action)) {
            await callPref(payload);
          } else {
            const token = await issueToken(payload);
            await callPref(Object.assign({}, payload, { token }));
          }
          await load();
        }
        catch (e) { setErr(String((e && e.message) || e)); }
        finally { setBusy(''); }
      }, [callPref, issueToken, load]);

      const items = data ? (data.items || []) : [];
      const pending = items.filter((x) => x.status === 'pending_review');
      const active = items.filter((x) => x.status === 'active');
      const enabled = data ? !!data.enabled : false;
      const btn = (danger) => ({ border: '1px solid ' + (danger ? 'rgba(220,38,38,.45)' : LINE), background: 'transparent', color: danger ? '#b91c1c' : TXT, padding: '3px 9px', borderRadius: 7, cursor: 'pointer', fontSize: 11.5, opacity: busy ? 0.6 : 1 });
      const field = { padding: '6px 10px', border: '1px solid ' + LINE, borderRadius: 8, fontSize: 12.5, background: 'transparent', color: TXT };

      const renderRow = (it) => h('article', { key: it.id, style: { padding: '10px 0', borderBottom: '1px dashed ' + LINE } },
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: SUB, marginBottom: 5, alignItems: 'center' } },
          h('span', null, '#' + it.id),
          h('span', null, it.scope === 'global' ? '全局' : it.scope === 'workspace' ? '工作区' : '本会话'),
          h('span', { style: { color: it.status === 'active' ? '#15803d' : AMBER } }, it.status === 'active' ? '已生效' : '待确认'),
          it.pinned ? h('span', null, '置顶') : null,
          h('span', null, '用过 ' + num(it.uses) + ' 次' + (it.lastUsedAt ? ' · 最近 ' + it.lastUsedAt : ''))),
        h('div', { style: { fontSize: 13.5, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, it.text),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 7 } },
          it.status === 'pending_review' ? h('button', { onClick: () => run({ action: 'confirm', id: it.id }), style: btn(false) }, '确认') : null,
          it.status === 'pending_review' ? h('button', {
            onClick: () => { if (window.confirm('驳回后这条候选会直接被删除，不能恢复。确定？')) run({ action: 'reject', id: it.id }); },
            style: btn(true),
          }, '驳回') : null,
          h('button', {
            onClick: () => { const t = window.prompt('改这条偏好的正文', it.text); if (t && t.trim()) run({ action: 'edit', id: it.id, text: t.trim() }); },
            style: btn(false),
          }, '编辑'),
          h('button', {
            onClick: () => { const s = window.prompt('范围：global / workspace / session', it.scope); if (s && ['global', 'workspace', 'session'].includes(s.trim())) run({ action: 'scope', id: it.id, scope: s.trim() }); },
            style: btn(false),
          }, '改范围'),
          h('button', { onClick: () => run({ action: 'pin', id: it.id, pin: !it.pinned }), style: btn(false) }, it.pinned ? '取消置顶' : '置顶'),
          h('button', {
            onClick: () => { if (window.confirm('硬删这条偏好，删了不能恢复。确定？')) run({ action: 'delete', id: it.id }); },
            style: btn(true),
          }, '删除')));

      return h(Card, { title: '长期偏好', icon: 'core', main: true, accent: BLUE },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, marginBottom: 10, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 12, color: SUB } },
            '候选 ' + num(pending.length) + ' 条 · 已生效 ' + num(active.length) + ' 条 · 自动召回' + (enabled ? '已打开' : '关闭中')),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h('button', { onClick: () => run({ action: 'on', enabled: !enabled }), style: btn(false) }, enabled ? '关闭自动召回' : '打开自动召回'),
            h('button', { onClick: () => run({ action: 'mute' }), style: btn(false) }, '这轮先别用'),
            h('button', { onClick: load, style: btn(false) }, '重新读取'))),
        err ? h('div', { style: { fontSize: 12.5, color: '#b91c1c', marginBottom: 8 } }, '出错：' + err) : null,
        h('div', { style: { display: 'flex', gap: 6, marginBottom: 10, flexWrap: 'wrap' } },
          h('input', {
            value: draft, onChange: (e) => setDraft(e.target.value), placeholder: '手动加一条偏好，例如：以后别加注释',
            style: Object.assign({ flex: '1 1 220px', minWidth: 160 }, field),
          }),
          h('select', { value: scope, onChange: (e) => setScope(e.target.value), style: field },
            h('option', { value: 'workspace' }, '工作区'),
            h('option', { value: 'global' }, '全局'),
            h('option', { value: 'session' }, '本会话')),
          h('button', {
            onClick: () => { const t = draft.trim(); if (t) { run({ action: 'add', text: t, scope }); setDraft(''); } },
            style: btn(false),
          }, '加候选')),
        !data ? h(Empty, null, '读取中…') : (items.length ? items.map(renderRow) : h(Empty, null, '还没有偏好条目。')),
        h('div', { style: { fontSize: 11.5, color: SUB, marginTop: 10, lineHeight: 1.8 } },
          '候选不会进提示词，确认后才生效。自动召回默认关闭，打开后只注入已确认条目，单轮上限 12 条 / 约 900 字。'));
    }

    function MemoryPanel() {
      const [d, setD] = useState(null);
      const [err, setErr] = useState('');
      const [at, setAt] = useState('');
      const [view, setView] = useState('overview');
      const load = useCallback(async () => {
        try {
          const r = await fetch('/memory-panel/status', { cache: 'no-store' });
          const raw = await r.text();
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const j = JSON.parse(raw);
          setD(j); setErr(''); setAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
        } catch (e) { setErr(String((e && e.message) || e)); }
      }, []);
      useEffect(() => { load(); const id = setInterval(load, 15000); return () => clearInterval(id); }, [load]);

      if (!d) {
        return h('div', { style: { height: '100%', overflowY: 'auto', background: BG, color: TXT, padding: '26px 28px' } },
          h('style', null, CSS),
          h('div', { style: { maxWidth: 1080, margin: '0 auto' } },
            h('div', { style: { fontSize: 19, fontWeight: 650, marginBottom: 14 } }, '记忆管家'),
            h(Card, { title: err ? '读取失败' : '读取中…', icon: 'water' }, h(Empty, null, err || '正在读取 memory_keeper 的状态…'))));
      }

      const p = d.pressure || {};
      const hasPct = p.available && typeof p.percent === 'number';
      const pct = hasPct ? p.percent : null;
      const t = d.today || {};
      const left = (p.pressureTokens != null && p.contextWindow) ? Math.max(0, p.contextWindow - p.pressureTokens) : null;
      const ls = d.lastSync;
      const lastSyncText = ls ? (clock(ls.at) + ' · ' + (typeof ls.ms === 'number' ? secs(ls.ms) : '耗时未记录')) : '—';
      const sl = d.sessionList || [];

      return h('div', { className: 'mk-root', style: { height: '100%', overflowY: 'auto', background: BG, color: TXT, padding: '24px 28px 44px', boxSizing: 'border-box' } },
        h('style', null, CSS),
        h('div', { style: { maxWidth: 1080, margin: '0 auto', width: '100%', minHeight: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center' } },

          h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, marginBottom: 14 } },
            h('div', null,
              h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' } },
                h('h1', { style: { fontSize: 20, fontWeight: 650, margin: 0 } }, '记忆管家'),
                h('span', { style: { fontSize: 12, color: SUB } }, 'dsh-syncheart · 本地长期记忆 · 只读面板')),
              h('div', { style: { fontSize: 12, color: SUB, marginTop: 4 } },
                'v' + (d.version || '?') + ' · 库结构 v' + (d.schemaVersion || '?') + (at ? ' · 读于 ' + at : '') + '（每 15 秒自动重读）' + (err ? ' · 上次失败：' + err : ''))),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 } },
              h(HealthLight, { health: d.health }),
              h('button', { onClick: load, style: { border: '1px solid ' + LINE, background: 'transparent', color: TXT, padding: '6px 11px', borderRadius: 8, cursor: 'pointer', fontSize: 12 } }, '重新读取'))),

          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 } },
            h('button', { onClick: () => setView('overview'), style: tabStyle(view === 'overview') }, '总览'),
            h('button', { onClick: () => setView('core'), style: tabStyle(view === 'core') }, '核心记忆 ' + num(d.cores)),
            h('button', { onClick: () => setView('summaries'), style: tabStyle(view === 'summaries') }, '压缩摘要 ' + num(d.summaries)),
            h('button', { onClick: () => setView('memoir'), style: tabStyle(view === 'memoir') }, '回忆录'),
            h('button', { onClick: () => setView('prefs'), style: tabStyle(view === 'prefs') },
              '长期偏好 ' + num(d.prefs && d.prefs.active) + ((d.prefs && d.prefs.pending) ? ' · 待确认 ' + num(d.prefs.pending) : ''))),

          h('div', { className: 'mk-grid', style: { display: view === 'overview' ? 'grid' : 'none', gridTemplateColumns: 'repeat(12,minmax(0,1fr))', gap: 14, alignItems: 'stretch' } },

            h(Card, { title: '上下文水位', icon: 'water', main: true, accent: hasPct ? levelColor(pct) : LINE, style: { gridColumn: 'span 6' } },
              hasPct
                ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' } },
                    h(Ring, { pct: pct }),
                    h('div', { style: { flex: '1 1 190px', minWidth: 170 } },
                      h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginBottom: 4 } },
                        h('span', { className: 'mk-num', key: pct.toFixed(1), style: { fontSize: 24, fontWeight: 650, color: levelColor(pct) } }, pct.toFixed(1) + '%'),
                        h('span', { style: { fontSize: 13, fontWeight: 600, color: levelColor(pct) } }, levelWord(pct))),
                      h('div', { style: { fontSize: 12, color: SUB, lineHeight: 1.7, marginBottom: 8 } }, levelNote(pct)),
                      h('div', { style: { fontSize: 13, marginBottom: 4, fontVariantNumeric: 'tabular-nums' } }, '已用 ' + num(p.pressureTokens) + ' / ' + num(p.contextWindow) + ' tokens'),
                      h(KV, { k: '上下文大小', v: num(p.contextWindow) + ' tokens' }),
                      h(KV, { k: '剩余', v: num(left) + ' tokens' })))
                : h(Empty, null, p.reason || p.error || '暂无上下文数据（先调用一次 memory_keeper status）')),

            h(Card, { title: '今日归档', icon: 'archive', style: { gridColumn: 'span 6' } },
              h(KV, { k: '索引总条数', v: num(d.indexed), strong: true }),
              h(KV, { k: '今日新增', v: num(t.todayAdded) }),
              (d.indexed > 0 && d.indexed === t.todayAdded) ? h('div', { style: { fontSize: 11.5, color: SUB, marginTop: 4 } }, '首次建索引：全部索引都是今天入库的。') : null,
              h(KV, { k: '涉及会话', v: num(d.sessions) + ' 个' }),
              h(KV, { k: '已保存快照', v: num(d.snapshots) + ' 个' }),
              h(KV, { k: '库体积', v: bytes(d.storage && d.storage.dbBytes) }),
              h(KV, { k: '快照体积', v: bytes(d.storage && d.storage.snapBytes) }),
              h(KV, { k: '今日同步', v: num(t.todaySyncs) + ' 次' }),
              h(KV, { k: '最近一次 sync', v: lastSyncText }),
              h(KV, { k: '压缩摘要', v: num(d.summaries) }),
              h(KV, { k: '核心记忆', v: num(d.cores) }),
              h(KV, { k: '摘要监听', v: String(d.summaryListener || '—').startsWith('已挂上') ? '已挂上' : String(d.summaryListener || '未挂上') }),
              h('details', { style: { marginTop: 8 } },
                h('summary', { style: { fontSize: 12.5, color: SUB } }, '会话明细（' + sl.length + '）'),
                h('div', { style: { marginTop: 6 } },
                  sl.length
                    ? sl.map((s) => h('div', { key: s.sessionId || s.id, title: s.sessionId || s.id, style: { display: 'flex', justifyContent: 'space-between', gap: 10, padding: '5px 0', borderBottom: '1px dashed ' + LINE, fontSize: 12 } },
                        h('span', { style: { fontFamily: 'ui-monospace,Consolas,monospace', color: SUB } }, s.id),
                        h('span', { style: { textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, num(s.indexed) + ' 条')))
                    : h(Empty, null, '还没有 sync 过')))),

            h(Card, { title: '近 7 日趋势', icon: 'trend', style: { gridColumn: 'span 6' } },
              h(Trend, { rows: d.trend || [] }),
              h('div', { style: { fontSize: 11.5, color: SUB, marginTop: 8 } }, '按本地日统计 · 新增来自 sync，命中来自 search / bring')),

            h(Card, { title: '命中记录', icon: 'hits', style: { gridColumn: 'span 6' } },
              h('div', { style: { fontSize: 12.5, color: SUB, marginBottom: 2 } }, '最近 3 条 query（已剔除测试）'),
              (d.recentHits && d.recentHits.length)
                ? d.recentHits.map((x, i) => h('div', { key: i, style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '7px 0', borderBottom: '1px dashed ' + LINE } },
                    h('span', null,
                      h('span', { style: { color: SUB, fontSize: 11.5, marginRight: 8, fontVariantNumeric: 'tabular-nums' } }, clockShort(x.at)),
                      h('span', { style: { fontSize: 13 } }, x.query || '—')),
                    h('span', { style: { fontVariantNumeric: 'tabular-nums', fontSize: 13, fontWeight: 600, textAlign: 'right' } }, num(x.hits) + ' 条')))
                : h(Empty, null, '还没有搜索记录'),
              h('div', { style: { height: 8 } }),
              h(KV, { k: '今日命中', v: num(t.todayHits) + ' 次' }),
              h(KV, { k: '屏蔽条数', v: d.blocked ? (num(d.blocked) + ' 条') : '0 条，无屏蔽' }))),

          view === 'prefs' ? h(PrefView, null) : (view !== 'overview' ? h(MemoryListView, { kind: view }) : null),

          h('div', { style: { marginTop: 14, textAlign: 'center', fontSize: 12, color: SUB, lineHeight: 1.8 } }, '面板可读写 · 偏好默认不注入 · 不自动切会话 · 不自动归档 · 导出走 memory_keeper export（JSONL）')));
    }

    function MemoryIcon(props) {
      const s = (props && props.size) || 16;
      return h('span', { 'aria-hidden': true, style: { width: s, height: s, lineHeight: 1, fontSize: s, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } }, '🐋');
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'memorykeeper', order: 6, label: () => '记忆管家',
        }, MemoryIcon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'memorykeeper',
        }, MemoryPanel));
      },
    };
  },
});
