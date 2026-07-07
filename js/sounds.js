/* Thock — keyboard sound engine.

   Primary voice: real recordings —
     · kbsim (github.com/tplai/kbsim, MIT): NK Cream → Keychron, Holy Panda →
       Drop, Topre → HHKB, Alpaca → NuPhy, buckling spring → Model M,
       MX Blue → Razer. Per-row press samples (R0–R4) + spacebar samples.
   Fallback voice: Web-Audio synthesis (filtered noise + short oscillators) —
   plays instantly while samples decode, or if fetching fails offline. */

export const SWITCHES = {
  keychron:  {label:'KEYCHRON',   board:'Keychron Q',        feel:'creamy thock',       stem:'#e6b93c'},
  holypanda: {label:'HOLY PANDA', board:'Drop · Holy Panda', feel:'deep tactile thock', stem:'#f0a05c'},
  hhkb:      {label:'HHKB',       board:'HHKB Professional', feel:'Topre thock',        stem:'#54506b'},
  nuphy:     {label:'NUPHY',      board:'NuPhy Air',         feel:'low-profile clack',  stem:'#e8735a'},
  modelm:    {label:'MODEL M',    board:'IBM Model M',       feel:'buckling spring',    stem:'#3d3a33'},
  razer:     {label:'RAZER',      board:'Razer BlackWidow',  feel:'green clicky',       stem:'#44d62c'},
};

const SAMPLE_SETS = {
  keychron:  {ext:'mp3', space:true},
  holypanda: {ext:'mp3', space:true},
  hhkb:      {ext:'mp3', space:true},
  nuphy:     {ext:'mp3', space:true},
  modelm:    {ext:'mp3', space:true},
  razer:     {ext:'mp3', space:false},
};

/* synth fallback profiles — noise-first voicing */
const PROFILES = {
  holypanda: {                                  /* heavy rounded tactile bump, deep dry thock */
    down: [
      {w:'noise', d:.012, g:.18, flt:{t:'bandpass', f:1600, q:1.5}},
      {w:'noise', d:.045, g:.32, flt:{t:'bandpass', f:300, q:1}, a:.002},
      {w:'sine', f:100, f2:62, d:.055, g:.45, a:.003},
      {w:'noise', d:.060, g:.07, flt:{t:'lowpass', f:250}, at:.008},
    ],
    up: [
      {w:'noise', d:.018, g:.09, flt:{t:'bandpass', f:800, q:1}},
      {w:'sine', f:115, d:.020, g:.07},
    ],
  },
  keychron: {
    down: [
      {w:'noise', d:.045, g:.34, flt:{t:'bandpass', f:380, q:1}, a:.003},
      {w:'noise', d:.020, g:.12, flt:{t:'bandpass', f:1200, q:1}},
      {w:'sine', f:110, f2:70, d:.050, g:.38, a:.004},
      {w:'noise', d:.060, g:.08, flt:{t:'lowpass', f:300}, at:.008},
    ],
    up: [
      {w:'noise', d:.018, g:.10, flt:{t:'bandpass', f:900, q:1}},
      {w:'sine', f:120, f2:90, d:.020, g:.08},
    ],
  },
  hhkb: {
    down: [
      {w:'sine', f:85, f2:48, d:.060, g:.55, a:.003},
      {w:'noise', d:.050, g:.30, flt:{t:'bandpass', f:320, q:.9}},
      {w:'noise', d:.018, g:.10, flt:{t:'bandpass', f:1000, q:1}},
      {w:'noise', d:.070, g:.07, flt:{t:'lowpass', f:250}, at:.010},
    ],
    up: [
      {w:'noise', d:.020, g:.09, flt:{t:'bandpass', f:700, q:1}},
      {w:'sine', f:110, d:.020, g:.07},
    ],
  },
  nuphy: {
    down: [
      {w:'noise', d:.018, g:.30, flt:{t:'bandpass', f:2100, q:1.3}},
      {w:'noise', d:.030, g:.18, flt:{t:'bandpass', f:700, q:1}},
      {w:'sine', f:170, f2:120, d:.025, g:.18},
    ],
    up: [
      {w:'noise', d:.012, g:.12, flt:{t:'bandpass', f:2500, q:1.5}},
      {w:'sine', f:160, d:.012, g:.06},
    ],
  },
  modelm: {
    down: [
      {w:'triangle', f:3150, d:.110, g:.050, flt:{t:'bandpass', f:3150, q:9}},
      {w:'triangle', f:4400, d:.090, g:.030, flt:{t:'bandpass', f:4400, q:9}},
      {w:'noise', d:.030, g:.16, flt:{t:'bandpass', f:2900, q:2}},
      {w:'noise', d:.040, g:.14, flt:{t:'bandpass', f:600, q:1}, at:.006},
      {w:'sine', f:180, f2:120, d:.045, g:.42, at:.006},
    ],
    up: [
      {w:'triangle', f:2700, d:.050, g:.028, flt:{t:'bandpass', f:2700, q:8}},
      {w:'noise', d:.015, g:.08, flt:{t:'highpass', f:2000}},
      {w:'sine', f:150, d:.020, g:.11},
    ],
  },
  razer: {
    down: [
      {w:'square', f:2500, d:.014, g:.10, flt:{t:'bandpass', f:2500, q:2.5}},
      {w:'noise', d:.016, g:.20, flt:{t:'highpass', f:2200}},
      {w:'noise', d:.030, g:.22, flt:{t:'bandpass', f:500, q:1}, at:.018},
      {w:'sine', f:150, f2:105, d:.030, g:.25, at:.018},
    ],
    up: [
      {w:'square', f:2100, d:.010, g:.07, flt:{t:'bandpass', f:2100, q:2.5}},
      {w:'noise', d:.012, g:.12, flt:{t:'highpass', f:2500}},
      {w:'sine', f:140, d:.015, g:.08},
    ],
  },
};

const rnd = (spread) => 1 + (Math.random() - .5) * spread;
const pick = (arr) => arr[(Math.random() * arr.length) | 0];

class Synth {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.noiseBuf = null;
    this.muted = false;
    this.volume = .55;
    this.sets = new Map();        // board id → decoded sample buffers
    this.loadState = new Map();   // board id → 'loading' | 'ready' | 'failed'
    this.lastDown = new Map();    // board id → last down-variant index (avoid repeats)
  }

  ensure() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return true;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    this.ctx = new AC({latencyHint: 'interactive'});
    const comp = this.ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.knee.value = 12;
    comp.ratio.value = 5;
    comp.attack.value = .001;
    comp.release.value = .08;
    comp.connect(this.ctx.destination);
    this.master = this.ctx.createGain();
    this.master.gain.value = this.muted ? 0 : this.volume;
    this.master.connect(comp);
    const len = this.ctx.sampleRate;
    this.noiseBuf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const ch = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
    return true;
  }

  setMuted(m) {
    this.muted = m;
    if (this.master) this.master.gain.value = m ? 0 : this.volume;
  }

  setVolume(v) {
    this.volume = Math.min(1, Math.max(0, v));
    if (this.master && !this.muted) this.master.gain.value = this.volume;
  }

  /* desk bell for price alerts — a strike, inharmonic partials, fast decay.
     Rides master gain, so mute/volume apply like any key. */
  bell() {
    if (!this.ensure()) return;
    const t = this.ctx.currentTime + .01;
    for (const [f, g, dur] of [[1244, .11, .9], [1661, .05, .65], [3322, .035, .3]]) {
      const o = this.ctx.createOscillator();
      const gn = this.ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      gn.gain.setValueAtTime(g, t);
      gn.gain.exponentialRampToValueAtTime(.0001, t + dur);
      o.connect(gn);
      gn.connect(this.master);
      o.start(t);
      o.stop(t + dur + .05);
    }
  }

  /* fetch + decode a board's sample set; safe to call repeatedly */
  async preload(id) {
    const spec = SAMPLE_SETS[id];
    if (!spec || this.loadState.get(id)) return;
    if (!this.ensure()) { this.loadState.set(id, 'failed'); return; }
    this.loadState.set(id, 'loading');
    const dir = `sounds/${id}`;
    const grab = async (name) => {
      try {
        const r = await fetch(`${dir}/${name}.${spec.ext}`);
        if (!r.ok) return null;
        return await this.ctx.decodeAudioData(await r.arrayBuffer());
      } catch { return null; }
    };
    try {
      const names = ['down_0', 'down_1', 'down_2', 'down_3', 'down_4'];
      if (spec.space) names.push('down_space', 'up_space');
      if (!spec.upFromDown) names.push('up');
      const bufs = Object.fromEntries(await Promise.all(names.map(async n => [n, await grab(n)])));
      const downs = [bufs.down_0, bufs.down_1, bufs.down_2, bufs.down_3, bufs.down_4].filter(Boolean);
      if (!downs.length) throw new Error('no samples');
      this.sets.set(id, {
        downs,
        byRow: [bufs.down_0, bufs.down_1, bufs.down_2, bufs.down_3, bufs.down_4],
        downSpace: bufs.down_space || null,
        up: bufs.up || null,
        upSpace: bufs.up_space || null,
        upFromDown: !!spec.upFromDown,
      });
      this.loadState.set(id, 'ready');
    } catch {
      this.loadState.set(id, 'failed');   // synth fallback stays
    }
  }

  sample(buf, {rate = 1, gain = 1, at = 0, dur = 0} = {}) {
    const t = this.ctx.currentTime + .001 + at;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(gain, t);
    if (dur) {                                  // truncate with a quick fade
      env.gain.setValueAtTime(gain, t + Math.max(0, dur - .02));
      env.gain.linearRampToValueAtTime(0, t + dur);
    }
    src.connect(env);
    env.connect(this.master);
    src.start(t);
    if (dur) src.stop(t + dur + .01);
  }

  /* phase: 'down' | 'up'.  area = key size in grid units.  row = board row 0-4. */
  play(switchId, phase, {area = 1, row = null} = {}) {
    if (this.muted) return;
    if (!this.ensure()) return;
    const set = this.sets.get(switchId);
    if (!set) {
      if (SAMPLE_SETS[switchId] && !this.loadState.get(switchId)) this.preload(switchId);
      return this.playSynth(switchId, phase, area);
    }
    const big = area >= 10;
    if (phase === 'down') {
      let buf, rate = rnd(.05);
      if (big && set.downSpace) buf = set.downSpace;
      else if (big) { buf = set.byRow[4] || pick(set.downs); rate *= .85; }   // no space sample: pitch down
      else if (row != null && set.byRow[row]) buf = set.byRow[row];
      else {
        let i = (Math.random() * set.downs.length) | 0;                        // avoid immediate repeats
        if (i === this.lastDown.get(switchId)) i = (i + 1) % set.downs.length;
        this.lastDown.set(switchId, i);
        buf = set.downs[i];
      }
      if (!big && area >= 6) rate *= .96;                                      // mid-size keys: a touch deeper
      this.sample(buf, {rate, gain: rnd(.22) * (big ? 1.12 : 1)});
    } else {
      if (set.upFromDown) {                     // scissor release: soft short tick from a press sample
        this.sample(pick(set.downs), {rate: 1.07 * rnd(.05), gain: .28 * rnd(.2), dur: .06});
      } else {
        const buf = (big && set.upSpace) || set.up;
        if (buf) this.sample(buf, {rate: rnd(.05) * (big && !set.upSpace ? .9 : 1), gain: .9 * rnd(.2)});
      }
    }
  }

  hit(t0, spec, pitch, gain) {
    const ctx = this.ctx;
    const t = t0 + (spec.at || 0) + Math.random() * .003;
    const d = spec.d * rnd(.2);
    const g = spec.g * gain * rnd(.28);
    let src;
    if (spec.w === 'noise') {
      src = ctx.createBufferSource();
      src.buffer = this.noiseBuf;
      src.loop = true;
      src.playbackRate.value = pitch * rnd(.06);
    } else {
      src = ctx.createOscillator();
      src.type = spec.w;
      const f = spec.f * pitch * rnd(.09);
      src.frequency.setValueAtTime(f, t);
      if (spec.f2) src.frequency.exponentialRampToValueAtTime(Math.max(20, spec.f2 * pitch), t + d);
    }
    let node = src;
    if (spec.flt) {
      const flt = ctx.createBiquadFilter();
      flt.type = spec.flt.t;
      flt.frequency.value = spec.flt.f * pitch;
      if (spec.flt.q) flt.Q.value = spec.flt.q;
      node.connect(flt);
      node = flt;
    }
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(g, t + (spec.a || .0012));
    env.gain.exponentialRampToValueAtTime(.0001, t + d);
    node.connect(env);
    env.connect(this.master);
    src.start(t);
    src.stop(t + d + .02);
  }

  playSynth(switchId, phase, area) {
    const prof = PROFILES[switchId];
    if (!prof) return;
    const hits = prof[phase] || [];
    const pitch = Math.min(1.12, Math.max(.78, 1.12 - .045 * Math.sqrt(area)));
    const gain = 1 + Math.min(area, 32) / 32 * .38;
    const t0 = this.ctx.currentTime + .001;
    for (const spec of hits) this.hit(t0, spec, pitch, gain);
    if (area >= 10 && phase === 'down') {
      this.hit(t0, {w:'noise', d:.02, g:.11, flt:{t:'bandpass', f:900, q:1}, at:.013}, pitch, gain);
      this.hit(t0, {w:'sine', f:150, f2:100, d:.035, g:.18, at:.016}, pitch * .92, gain);
    }
  }
}

export const synth = new Synth();
