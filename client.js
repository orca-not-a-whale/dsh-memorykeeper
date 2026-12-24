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

    const fmt = (n) => (n == null || Number.isNaN(Number(n)) ? '—' : Number(n).toLocaleString('zh-CN'));
    const levelColor = (p) => (p >= 70 ? '#2f6feb' : '#16a34a');
    const levelWord = (p) => (p >= 70 ? '上下文准备压缩' : '正常');
    const levelTip = (p) => (p >= 70 ? '到 70% 了：只是提示准备压缩上下文，不是报警。可以先 snapshot 留个底。' : '状态正常，不自动压缩。');

    function Card(props) {
      return h('section', { style: Object.assign({ background: CARD, border: '1px solid ' + LINE, borderRadius: 14, padding: '16px 18px', minWidth: 0 }, props.style) },
        h('div', { style: { fontSize: 12, letterSpacing: 1, color: SUB, marginBottom: 10, fontWeight: 600 } }, props.title),
        props.children);
    }

    function KV(props) {
      return h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '7px 0', borderBottom: '1px dashed ' + LINE } },
        h('span', { style: { color: SUB, fontSize: 13 } }, props.k),
        h('b', { style: { fontWeight: 600, fontSize: 13 } }, props.v));
    }

    function Ring(props) {
      const pct = props.pct;
      const r = 54, c = 2 * Math.PI * r;
      const color = levelColor(pct);
      return h('div', { style: { position: 'relative', width: 148, height: 148, flex: '0 0 auto', margin: '0 auto' } },
        h('svg', { viewBox: '0 0 120 120', style: { display: 'block', width: '100%', height: '100%' } },
          h('circle', { cx: 60, cy: 60, r: r, fill: 'none', stroke: 'rgba(128,128,128,0.18)', strokeWidth: 10 }),
          h('circle', { cx: 60, cy: 60, r: r, fill: 'none', stroke: color, strokeWidth: 10, strokeLinecap: 'round', strokeDasharray: (c * Math.max(0, Math.min(100, pct)) / 100) + ' ' + c, transform: 'rotate(-90 60 60)' })),
        h('div', { style: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' } },
          h('div', { style: { fontSize: 30, fontWeight: 650, lineHeight: 1.1 } }, pct.toFixed(1) + '%'),
          h('div', { style: { fontSize: 12, color: SUB, marginTop: 4 } }, '上下文已用')));
    }

    function Empty(props) {
      return h('div', { style: { color: SUB, fontSize: 13, padding: '18px 0' } }, props.children || '暂无数据');
    }

    function MemoryPanel() {
      const [d, setD] = useState(null);
      const [err, setErr] = useState('');
      const [at, setAt] = useState('');
      const load = useCallback(async () => {
        try {
          const r = await fetch('/memory-panel/status', { cache: 'no-store' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const j = await r.json();
          setD(j); setErr(''); setAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
        } catch (e) { setErr(String((e && e.message) || e)); }
      }, []);
      useEffect(() => { load(); const id = setInterval(load, 15000); return () => clearInterval(id); }, [load]);

      if (!d) {
        return h('div', { style: { height: '100%', overflowY: 'auto', background: BG, color: TXT, padding: '26px 28px' } },
          h('div', { style: { maxWidth: 1040, margin: '0 auto' } },
            h('div', { style: { fontSize: 19, fontWeight: 650, marginBottom: 14 } }, '记忆管家'),
            h(Card, { title: err ? '读取失败' : '读取中…' }, h(Empty, null, err || '正在读取 memory_keeper 的状态…'))));
      }

      const p = d.pressure || {};
      const hasPct = p.available && typeof p.percent === 'number';
      const pct = hasPct ? p.percent : null;
      const t = d.today || {};
      const left = (p.pressureTokens != null && p.contextWindow) ? Math.max(0, p.contextWindow - p.pressureTokens) : null;

      return h('div', { style: { height: '100%', overflowY: 'auto', background: BG, color: TXT, padding: '24px 28px 44px' } },
        h('div', { style: { maxWidth: 1040, margin: '0 auto' } },

          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 4 } },
            h('h1', { style: { fontSize: 20, fontWeight: 650, margin: 0 } }, '记忆管家'),
            h('span', { style: { fontSize: 12, color: SUB } }, 'dsh-syncheart · 本地长期记忆 · 只读面板')),
          h('div', { style: { fontSize: 12, color: SUB, marginBottom: 16 } },
            'v' + (d.version || '?') + ' · 库结构 v' + (d.schemaVersion || '?') + (at ? ' · 读于 ' + at : '') + '（每 15 秒自动重读）' + (err ? ' · 上次失败：' + err : '')),

          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14, marginBottom: 14 } },
            h(Card, { title: '上下文占比' },
              hasPct
                ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' } },
                    h(Ring, { pct: pct }),
                    h('div', { style: { flex: '1 1 160px', minWidth: 150 } },
                      h('div', { style: { fontSize: 13, marginBottom: 8 } },
                        '当前会话已用 ', h('b', null, pct.toFixed(1) + '%'),
                        '，', h('b', { style: { color: levelColor(pct) } }, levelWord(pct))),
                      h('div', { style: { fontSize: 12, color: SUB, lineHeight: 1.8 } },
                        '上下文大小 ', h('b', null, fmt(p.contextWindow) + ' tokens'), ' · 已用 ', fmt(p.pressureTokens), ' tokens'),
                      h('div', { style: { fontSize: 12, color: SUB, lineHeight: 1.8 } }, levelTip(pct)),
                      p.notice ? h('div', { style: { fontSize: 12, color: levelColor(pct), marginTop: 6 } }, p.notice) : null))
                : h(Empty, null, p.error || p.reason || '暂无数据')),

            h(Card, { title: 'Token 估算' },
              hasPct
                ? h('div', null,
                    h('div', { style: { fontSize: 28, fontWeight: 650, lineHeight: 1.2 } }, fmt(p.pressureTokens), h('span', { style: { fontSize: 13, fontWeight: 400, color: SUB, marginLeft: 6 } }, '已用')),
                    h('div', { style: { height: 12, borderRadius: 999, background: 'rgba(128,128,128,0.16)', overflow: 'hidden', margin: '14px 0 12px' } },
                      h('div', { style: { width: Math.min(100, Math.max(0, pct)) + '%', height: '100%', borderRadius: 999, background: levelColor(pct) } })),
                    h(KV, { k: '上下文大小', v: fmt(p.contextWindow) + ' tokens' }),
                    h(KV, { k: '剩余', v: fmt(left) + ' tokens' }))
                : h(Empty, null, '暂无 Token 数据')),

          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14, marginBottom: 14 } },
            h(Card, { title: '今日归档' },
              h(KV, { k: '索引总条数', v: fmt(d.indexed) }),
              h(KV, { k: '涉及会话', v: fmt(d.sessions) }),
              h(KV, { k: '已保存快照', v: fmt(d.snapshots) }),
              h(KV, { k: '今日新增', v: fmt(t.todayAdded) })),
            h(Card, { title: '命中记录' },
              h('div', { style: { fontSize: 28, fontWeight: 650, lineHeight: 1.2 } }, fmt(t.todayHits), h('span', { style: { fontSize: 13, fontWeight: 400, color: SUB, marginLeft: 6 } }, '今日命中')),
              h('div', { style: { fontSize: 12, color: SUB, margin: '8px 0 12px' } }, '由审计表当天 search / bring 累加'),
              h(KV, { k: '今日同步', v: fmt(t.todaySyncs) + ' 次' }),
              h(KV, { k: '屏蔽条数', v: fmt(d.blocked) }))),

          h(Card, { title: '一键导出' },
            h('div', { style: { fontSize: 13, lineHeight: 1.8, color: SUB } }, '导出请走 memory_keeper 的 export 动作，生成 JSONL 只读副本；快照 snapshot 不等于导出。面板不提供任何写操作。'),
            h('div', { style: { marginTop: 10 } },
              h('button', { onClick: load, style: { border: '1px solid ' + LINE, background: 'transparent', color: TXT, padding: '6px 12px', borderRadius: 8, cursor: 'pointer', fontSize: 12.5 } }, '重新读取'))),

          h('div', { style: { marginTop: 18, textAlign: 'center', fontSize: 12, color: SUB } }, '只读面板 · 不自动注入 · 不自动切会话 · 不自动归档'))));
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
