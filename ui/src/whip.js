const RUNNING_QUIPS = [
  '你 拿小皮鞭抽了抽 啥子龙：“别摸鱼，快写代码！”',
  '你 轻轻鞭策了 啥子龙：“加速加速，等着用呢！”',
  '你 挥起小皮鞭催了催 啥子龙，啥子龙打字速度 +1%',
  '你 拍了拍正在冒汗的 啥子龙：“稳住别跑偏！”',
];
const IDLE_QUIPS = [
  '你 拿小皮鞭抽了抽发呆的 啥子龙，啥子龙咽了口口水',
  '你 轻轻敲了敲 啥子龙 的龙角：“醒醒，准备干活！”',
  '你 挥了挥小皮鞭，啥子龙自觉坐直了',
];

function envelope(audio, start, attack, peak, end) {
  const gain = audio.createGain();
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.linearRampToValueAtTime(peak, start + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, end);
  gain.connect(audio.destination);
  return gain;
}

function playNoise(audio, buffer, { type, from, to = from, start, end, peak }) {
  const noise = audio.createBufferSource();
  const filter = audio.createBiquadFilter();
  noise.buffer = buffer;
  filter.type = type;
  filter.Q.value = 0.8;
  filter.frequency.setValueAtTime(from, start);
  filter.frequency.exponentialRampToValueAtTime(to, end);
  noise.connect(filter);
  filter.connect(envelope(audio, start, type === 'bandpass' ? 0.014 : 0.002, peak, end));
  noise.start(start);
  noise.stop(end);
}

function floatBadge(anchor, label) {
  const pop = document.createElement('span');
  pop.className = 'whip-pop';
  pop.textContent = label;
  pop.setAttribute('aria-hidden', 'true');
  document.body.append(pop);

  const rect = anchor.getBoundingClientRect();
  const halfWidth = pop.offsetWidth / 2;
  const halfHeight = pop.offsetHeight / 2;
  const { clientWidth, clientHeight } = document.documentElement;
  const x = Math.max(halfWidth + 4, Math.min(rect.left + rect.width / 2, clientWidth - halfWidth - 4));
  const y = Math.max(halfHeight + 28, Math.min(rect.top - 8, clientHeight - halfHeight - 4));
  pop.style.left = `${x}px`;
  pop.style.top = `${y}px`;

  const timeout = setTimeout(remove, 800);
  pop.addEventListener('animationend', remove, { once: true });
  function remove() {
    clearTimeout(timeout);
    pop.remove();
  }
}

export function createWhipController({ isSoundEnabled, onNotice }) {
  let audio;
  let noise;
  let combo = 0;
  let comboTimer;
  const hitCleanups = new WeakMap();

  async function playCrack() {
    if (!isSoundEnabled() || !window.AudioContext) return;
    try {
      audio ??= new window.AudioContext();
      if (audio.state !== 'running') await audio.resume();
    } catch {
      return; // Audio may be blocked by the host. Keep the visual feedback.
    }
    if (audio.state !== 'running' || !isSoundEnabled()) return;

    if (!noise) {
      noise = audio.createBuffer(1, Math.ceil(audio.sampleRate * 0.055), audio.sampleRate);
      const samples = noise.getChannelData(0);
      for (let i = 0; i < samples.length; i += 1) samples[i] = Math.random() * 2 - 1;
    }
    const start = audio.currentTime;
    const snap = start + 0.055;
    const end = start + 0.14;
    playNoise(audio, noise, { type: 'bandpass', from: 600, to: 2400, start, end: snap, peak: 0.07 });
    playNoise(audio, noise, { type: 'highpass', from: 2800, start: snap, end: snap + 0.035, peak: 0.16 });

    const pitch = audio.createOscillator();
    pitch.type = 'triangle';
    pitch.frequency.setValueAtTime(1200, snap);
    pitch.frequency.exponentialRampToValueAtTime(180, snap + 0.045);
    pitch.connect(envelope(audio, snap, 0.002, 0.08, end));
    pitch.start(snap);
    pitch.stop(end);
  }

  function shake(avatar) {
    hitCleanups.get(avatar)?.();
    void avatar.offsetWidth;
    avatar.classList.add('whip-hit');
    const timeout = setTimeout(cleanup, 400);
    avatar.addEventListener('animationend', cleanup, { once: true });
    hitCleanups.set(avatar, cleanup);

    function cleanup() {
      clearTimeout(timeout);
      avatar.removeEventListener('animationend', cleanup);
      avatar.classList.remove('whip-hit');
      hitCleanups.delete(avatar);
    }
  }

  function whip({ anchorEl, avatarEl, isRunning }) {
    combo += 1;
    clearTimeout(comboTimer);
    comboTimer = setTimeout(() => { combo = 0; }, 4000);
    void playCrack();

    const avatar = avatarEl ?? anchorEl?.closest('.message')?.querySelector('.avatar-codex');
    if (avatar) shake(avatar);

    let badge;
    let notice;
    if (combo === 1) {
      const quips = isRunning ? RUNNING_QUIPS : IDLE_QUIPS;
      badge = '啪！';
      notice = quips[Math.floor(Math.random() * quips.length)];
    } else if (combo < 5) {
      badge = `啪！×${combo}`;
      notice = `你 连续鞭策了 啥子龙 ×${combo}，啥子龙正在疯狂敲键盘`;
    } else if (combo < 10) {
      badge = `啪啪啪！×${combo}`;
      notice = `你 狂抽了 啥子龙 ×${combo}，小龙尾巴都快敲出火星子了`;
    } else {
      badge = `冒烟加速！×${combo}`;
      notice = `你 连续鞭策了 啥子龙 ×${combo}！再抽就要冒烟过热啦`;
    }
    if (anchorEl) floatBadge(anchorEl, badge);
    onNotice(notice);
  }

  return { whip };
}
