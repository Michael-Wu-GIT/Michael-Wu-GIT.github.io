// 由 index.html 内联脚本抽取而来(配合 CSP script-src 'self')

document.getElementById('navToggle').addEventListener('click', function() {
        document.getElementById('navLinks').classList.toggle('active');
    });
    document.querySelectorAll('.nav-links a').forEach(a => {
        a.addEventListener('click', () => {
            document.getElementById('navLinks').classList.remove('active');
        });
    });
    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                entry.target.classList.add('visible');
            }
        });
    }, { threshold: 0.1 });
    document.querySelectorAll('.fade-in').forEach(el => observer.observe(el));
    const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    const API_BASE_URL = window.MESSAGE_API_BASE || (window.location.protocol === 'file:' ? 'http://localhost:3000' : isLocalHost ? window.location.origin : 'https://message-api-o8nd.onrender.com');

    function setMessageStatus(text, isError = false) {
        const status = document.getElementById('messageStatus');
        status.textContent = text;
        status.classList.toggle('error', isError);
    }

    async function handleForm(e) {
        e.preventDefault();
        const form = e.target;
        const formData = new FormData(form);
        const company = String(formData.get('company') || '').trim();
        const phone = String(formData.get('phone') || '').trim();
        const content = String(formData.get('content') || '').trim();

        if (!company || !phone || !content) {
            setMessageStatus('请填写公司名称、联系电话和咨询需求。', true);
            return;
        }

        const button = form.querySelector('button[type="submit"]');
        button.disabled = true;
        setMessageStatus('正在提交…');

        try {
            const response = await fetch(`${API_BASE_URL}/api/messages`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ companyName: company, phone, content })
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || '留言提交失败');
            form.reset();
            setMessageStatus('提交成功，我会在 24 小时内与您联系。');
        } catch (error) {
            setMessageStatus(error.message || '留言提交失败，请稍后重试。', true);
        } finally {
            button.disabled = false;
        }
    }

// 表单提交绑定(替代原 onsubmit 内联事件)
document.querySelector('.contact-form')?.addEventListener('submit', handleForm);

/* AI 板块交互：整卡点击展开/收起 + 同组互斥 + 轻量入场动画
   渐进增强 —— 本段不执行时，原生 details 折叠仍可正常展开收起 */
(function () {
    var section = document.getElementById('ai');
    if (!section) return;

    var items = section.querySelectorAll('.ai-detail');
    if (!items.length) return;

    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // 同组单开互斥 + 展开入场动画
    function onToggle(current) {
        if (!current.open) return;
        items.forEach(function (other) {
            if (other !== current && other.open) other.open = false;
        });
        var body = current.querySelector('.ai-detail-body');
        if (reduce || !body || typeof Element.prototype.animate !== 'function') return;
        body.animate(
            [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'translateY(0)' }],
            { duration: 180, easing: 'ease-out' }
        );
    }

    items.forEach(function (item) {
        item.addEventListener('toggle', function () { onToggle(item); });
    });

    // 整卡点击：委托到卡片，避开 summary / 链接 / 划词选择
    section.querySelectorAll('.case-card').forEach(function (card) {
        var box = card.querySelector('.ai-detail');
        if (!box) return;
        card.addEventListener('click', function (e) {
            var t = e.target;
            if (!t || !t.closest) return;
            if (t.closest('summary')) return;
            if (t.closest('a')) return;
            var sel = window.getSelection();
            if (sel && String(sel).length > 0) return;
            box.open = !box.open;
        });
    });
})();
