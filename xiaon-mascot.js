(function () {
    var stage = document.getElementById('xiaon-mascot');
    var bubble = document.getElementById('mascot-bubble');
    if (!stage) return;

    /* 固定立绘：不再加载表情库，也不显示当前心情。 */
    var sprite = document.createElement('img');
    sprite.className = 'x-sprite';
    sprite.src = 'assets/xiaon/xiaon-01.webp';
    sprite.alt = '';
    sprite.draggable = false;
    sprite.decoding = 'async';
    stage.appendChild(sprite);
    function reveal() { stage.classList.add('is-ready'); }
    if (sprite.complete && sprite.naturalWidth) reveal();
    else {
        sprite.addEventListener('load', reveal, { once: true });
        sprite.addEventListener('error', reveal, { once: true });
        setTimeout(reveal, 1200);
    }

    /* 待机时随机冒的语录 */
    var idleLines = [
        '算了，摆烂了',
        '这需求谁写的？',
        '……行吧',
        '我牛不牛',
        '今天也要加油鸭',
        '别催，在写了',
        '又崩了，麻了'
    ];

    /* 连点三下的固定台词，第四次开始不理人 */
    var taps = ['点我干嘛', '点我干嘛', '再点要收费了'];

    var MAX_TAPS = taps.length;
    var LOCK_MS = 6000;

    var bubbleTimer = 0, idleTimer = 0, unlockTimer = 0;
    var lastIdle = -1, taps_done = 0, locked = false;

    function say(text, ms) {
        if (!bubble) return;
        bubble.textContent = text;
        bubble.classList.add('is-on');
        clearTimeout(bubbleTimer);
        bubbleTimer = setTimeout(function () {
            bubble.classList.remove('is-on');
        }, ms || 2800);
    }

    function scheduleIdle(delay) {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(quote, delay || (9000 + Math.random() * 8000));
    }

    function quote() {
        if (document.hidden) {
            scheduleIdle();
            return;
        }
        var pick = Math.floor(Math.random() * idleLines.length);
        if (pick === lastIdle) pick = (pick + 1) % idleLines.length;
        lastIdle = pick;
        say(idleLines[pick], 3000);
        scheduleIdle();
    }

    function bounce() {
        if (!sprite.animate) return;
        if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        sprite.animate([
            { transform: 'scale(1, 1)' },
            { transform: 'scale(1.05, 0.94)' },
            { transform: 'scale(0.98, 1.02)' },
            { transform: 'scale(1, 1)' }
        ], { duration: 320, easing: 'cubic-bezier(0.22, 1.2, 0.36, 1)' });
    }

    /* 连点逻辑：三次一套，点满锁 6 秒 */
    function tap() {
        if (locked) return;
        clearTimeout(bubbleTimer);
        clearTimeout(idleTimer);

        var step = Math.min(taps_done, taps.length - 1);
        taps_done++;
        bounce();
        say(taps[step], 2400);

        if (taps_done >= MAX_TAPS) {
            locked = true;
            clearTimeout(unlockTimer);
            unlockTimer = setTimeout(function () {
                locked = false;
                taps_done = 0;
                scheduleIdle();
            }, LOCK_MS);
        } else {
            scheduleIdle(4500);
        }
    }

    stage.addEventListener('pointerdown', function (event) {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        tap();
    });

    stage.addEventListener('keydown', function (event) {
        if (event.key === ' ' || event.key === 'Enter') {
            event.preventDefault();
            tap();
        }
    });

    document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
            clearTimeout(idleTimer);
            idleTimer = 0;
        } else if (!locked && idleTimer === 0) {
            scheduleIdle();
        }
    });

    /* 进场先打个招呼 */
    say('来啦 亲', 2600);
    scheduleIdle(3600);
})();
