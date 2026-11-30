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
const PET_QUIPS = [
  '你 摸了摸 哈基米 的猫耳，架构灵感 +10% ✨',
  '你 给 哈基米 投喂了一条小鱼干，哈基米发出咕噜咕噜声',
  '你 轻轻揉了揉 哈基米 的呆毛：“今天也要稳稳验收哦！”',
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

function floatBadge(anchor, label, className) {
  const pop = document.createElement('span');
  pop.className = className;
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

export function createInteractController({ isSoundEnabled, onNotice, onOverheatChange }) {
  let audio;
  let noise;
  let whipCombo = 0;
  let totalWhips = 0;
  let overheated = false;
  let whipTimer;
  let overheatTimer;
  let petCombo = 0;
  let petTimer;
  const hitCleanups = new WeakMap();

  async function enableAudio() {
    if (!isSoundEnabled() || !window.AudioContext) return false;
    try {
      audio ??= new window.AudioContext();
      if (audio.state !== 'running') await audio.resume();
    } catch {
      return false; // Audio may be blocked by the host. Keep the visual feedback.
    }
    return audio.state === 'running' && isSoundEnabled();
  }

  async function playCrack() {
    if (!await enableAudio()) return;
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

  async function playChime() {
    if (!await enableAudio()) return;
    const start = audio.currentTime;
    for (const [frequency, offset, type] of [[1046, 0, 'sine'], [1318, 0.075, 'triangle']]) {
      const note = audio.createOscillator();
      const at = start + offset;
      const end = at + 0.105;
      note.type = type;
      note.frequency.value = frequency;
      note.connect(envelope(audio, at, 0.012, 0.065, end));
      note.start(at);
      note.stop(end);
    }
  }

  function animateHit(avatar, className) {
    hitCleanups.get(avatar)?.();
    void avatar.offsetWidth;
    avatar.classList.add(className);
    const timeout = setTimeout(cleanup, 400);
    avatar.addEventListener('animationend', cleanup, { once: true });
    hitCleanups.set(avatar, cleanup);

    function cleanup() {
      clearTimeout(timeout);
      avatar.removeEventListener('animationend', cleanup);
      avatar.classList.remove(className);
      hitCleanups.delete(avatar);
    }
  }

  function whip({ anchorEl, avatarEl, isRunning }) {
    whipCombo += 1;
    totalWhips += 1;
    clearTimeout(whipTimer);
    whipTimer = setTimeout(() => { whipCombo = 0; }, 4000);
    if (overheated || whipCombo >= 6) {
      clearTimeout(overheatTimer);
      overheatTimer = setTimeout(() => {
        overheated = false;
        onOverheatChange(false);
      }, 15_000);
      if (!overheated) {
        overheated = true;
        onOverheatChange(true);
      }
    }
    void playCrack();

    const avatar = avatarEl ?? anchorEl?.closest('.message')?.querySelector('.avatar-codex');
    if (avatar) animateHit(avatar, 'whip-hit');

    let badge;
    let notice;
    if (whipCombo === 1) {
      const quips = isRunning ? RUNNING_QUIPS : IDLE_QUIPS;
      badge = '啪！';
      notice = quips[Math.floor(Math.random() * quips.length)];
    } else if (whipCombo < 6) {
      badge = `啪！×${whipCombo}`;
      notice = `你 连续鞭策了 啥子龙 ×${whipCombo}，啥子龙正在疯狂敲键盘`;
    } else if (whipCombo < 10) {
      badge = `🔥 红温加速！×${whipCombo}`;
      notice = `你 狂抽了 啥子龙 ×${whipCombo}，小龙尾巴都快敲出火星子了`;
    } else {
      badge = `💨 冒烟啦！×${whipCombo}`;
      notice = `你 连续鞭策了 啥子龙 ×${whipCombo}！小龙已经冒烟啦`;
    }
    if (anchorEl) floatBadge(anchorEl, badge, 'whip-pop');
    onNotice(notice);
  }

  function pet({ anchorEl, avatarEl }) {
    petCombo += 1;
    clearTimeout(petTimer);
    petTimer = setTimeout(() => { petCombo = 0; }, 4000);
    void playChime();
    animateHit(avatarEl, 'pet-hit');

    let badge;
    let notice;
    if (petCombo === 1) {
      badge = '✨ 摸摸头';
      notice = PET_QUIPS[Math.floor(Math.random() * PET_QUIPS.length)];
    } else if (petCombo < 5) {
      badge = `✨ 咕噜咕噜 ×${petCombo}`;
      notice = `你 连续摸了摸 哈基米 的猫耳 ×${petCombo}，咕噜声越来越响 ✨`;
    } else {
      badge = `🐟 投喂小鱼干 ×${petCombo}`;
      notice = `你 疯狂投喂了 哈基米 ×${petCombo} 条小鱼干，猫耳开心到翘起来啦 🐟`;
    }
    floatBadge(anchorEl, badge, 'pet-pop');
    onNotice(notice);
  }

  return { whip, pet, get totalWhips() { return totalWhips; } };
}
