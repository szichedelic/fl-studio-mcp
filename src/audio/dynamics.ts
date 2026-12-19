// Stereo power is summed after filtering. Never fold to mono for a band test.
export const powerDb = (power: number) => 10 * Math.log10(Math.max(1e-20, power));
export function quantile(values: number[], q: number) {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b),
    x = (v.length - 1) * q,
    i = Math.floor(x);
  return v[i] + (x - i) * ((v[i + 1] ?? v[i]) - v[i]);
}

// K weighting for BS.1770 stereo. Filter continuously across block boundaries.
function weighting(rate: number) {
  function biquad(f: number, q: number, gain?: number) {
    const k = Math.tan((Math.PI * f) / rate),
      d = 1 + k / q + k * k;
    const v = 10 ** ((gain ?? 0) / 20),
      m = v ** 0.4996667741545416;
    const [b0, b1, b2] = gain
      ? [(v + (m * k) / q + k * k) / d, (2 * (k * k - v)) / d, (v - (m * k) / q + k * k) / d]
      : [1, -2, 1];
    const a1 = (2 * (k * k - 1)) / d,
      a2 = (1 - k / q + k * k) / d;
    let s1 = 0,
      s2 = 0;
    return (x: number) => {
      const y = x * b0 + s1;
      s1 = x * b1 - y * a1 + s2;
      s2 = x * b2 - y * a2;
      return y;
    };
  }
  const shelf = biquad(1681.974450955533, 0.7071752369554196, 3.99984385397),
    hp = biquad(38.13547087602444, 0.5003270373238773);
  return (x: number) => hp(shelf(x));
}
export function loudness(data: Float32Array, rate: number) {
  const left = weighting(rate),
    right = weighting(rate),
    blocks: number[] = [];
  let energy = 0,
    n = 0;
  for (let i = 0; i < data.length; i += 2) {
    energy += left(data[i]) ** 2 + right(data[i + 1]) ** 2;
    n++;
    if (i / 2 + 1 === Math.round(((blocks.length + 1) * rate) / 10)) {
      blocks.push(energy / n);
      energy = n = 0;
    }
  }
  const toLU = (power: number) => powerDb(power) - 0.691;
  function windows(length: number) {
    const values = [];
    for (let i = length; i <= blocks.length; i++)
      values.push(blocks.slice(i - length, i).reduce((a, b) => a + b, 0) / length);
    return values;
  }
  const avg = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const ungated = windows(4).filter((e) => toLU(e) >= -70),
    gate = ungated.length ? avg(ungated) / 10 : 0;
  const gated = ungated.filter((e) => e >= gate);
  return {
    median3sLUFS: quantile(windows(30).map(toLU), 0.5),
    integratedLUFS: gated.length ? toLU(avg(gated)) : null,
  };
}

// Reuse one zero-padded radix-2 transform for each channel and frame.
export function bandMeter(rate: number, seconds: number) {
  const size = Math.round(rate * seconds),
    N = 2 ** Math.ceil(Math.log2(size)),
    re = new Float64Array(N),
    im = new Float64Array(N);
  const hann = Float64Array.from(
    { length: size },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1))
  );
  const norm = 2 / (N * hann.reduce((s, x) => s + x * x, 0));
  const fft = transform(N);
  function power(data: Float32Array, frame: number, lo: number, hi: number) {
    let total = 0;
    for (let ch = 0; ch < 2; ch++) {
      im.fill(0);
      re.fill(0);
      for (let i = 0; i < size; i++) re[i] = hann[i] * data[(frame + i) * 2 + ch];
      fft(re, im);
      for (let k = Math.ceil((lo * N) / rate); k <= Math.min(N / 2, Math.floor((hi * N) / rate)); k++)
        total += re[k] ** 2 + im[k] ** 2;
    }
    return total * norm;
  }
  return { size, power };
}

export function transform(N: number) {
  const cos = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / N));
  const sin = Float64Array.from({ length: N / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / N));
  const reverse = new Uint32Array(N);
  for (let i = 0, j = 0; i < N; i++) {
    reverse[i] = j;
    let bit = N >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j |= bit;
  }
  return (re: Float64Array, im: Float64Array, inverse = false) => {
    for (let i = 0; i < N; i++) {
      const j = reverse[i];
      if (j <= i) continue;
      const a = re[i],
        b = im[i];
      re[i] = re[j];
      im[i] = im[j];
      re[j] = a;
      im[j] = b;
    }
    for (let span = 2; span <= N; span *= 2) {
      const half = span / 2,
        step = N / span;
      for (let pos = 0; pos < N; pos += span)
        for (let i = pos, k = 0; i < pos + half; i++, k += step) {
          const j = i + half,
            s = inverse ? -sin[k] : sin[k],
            a = cos[k] * re[j] - s * im[j],
            b = s * re[j] + cos[k] * im[j];
          re[j] = re[i] - a;
          im[j] = im[i] - b;
          re[i] += a;
          im[i] += b;
        }
    }
    if (inverse)
      for (let i = 0; i < N; i++) {
        re[i] /= N;
        im[i] /= N;
      }
  };
}
