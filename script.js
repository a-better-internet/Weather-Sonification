(function () {
  const { useEffect, useRef, useState } = React;

  function WeatherSonification() {
    // --- UI state ---
    const [isPlaying, setIsPlaying] = useState(false);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);

    // user-entered string
    const [locationInput, setLocationInput] = useState("Pittsburgh");

    // resolved place (name + country) and coords used for fetch
    const [place, setPlace] = useState({ name: "Pittsburgh, US", lat: 40.44, lon: -79.99 });

    // normalized weather (OpenWeather-ish)
    const [weather, setWeather] = useState(null);

    // --- Audio graph refs ---
    const audioCtxRef = useRef(null);
    const oscRefs = useRef([]);           // OscillatorNodes
    const oscGainRefs = useRef([]);       // per-osc gains
    const filterRef = useRef(null);       // lowpass
    const windNoiseRef = useRef(null);    // {src, bp, gain} or null
    const masterGainRef = useRef(null);
    const compRef = useRef(null);         // DynamicsCompressor
    const rafRef = useRef(null);
    const playingRef = useRef(false);     // for stable RAF loop

    // Diffusion (pressure-controlled) nodes
    const convolverRef = useRef(null);
    const diffSendRef = useRef(null);
    const diffReturnRef = useRef(null);

    // --- Live-update (polling) refs ---
    const POLL_MS = 45000;
    const pollTimerRef = useRef(null);
    const visibleRef = useRef(true);

    // weather-driven parameter refs read by the RAF loop
    const cloudsRef = useRef(0);
    const humidityRef = useRef(50);
    const baseFreqsRef = useRef([160, 240, 320]); // current targets for osc 0/1/2

    // ---------- Helpers ----------
    const initAudio = () => {
      if (!audioCtxRef.current) {
        audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
      }
      return audioCtxRef.current;
    };

    const stopRAF = () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
    const linMap = (x, inMin, inMax, outMin, outMax) => {
      const t = (clamp(x, inMin, inMax) - inMin) / (inMax - inMin);
      return outMin + t * (outMax - outMin);
    };

    // ---------- Geocoding + Weather ----------
    const geocodeName = async (name) => {
      const q = encodeURIComponent(name.trim());
      const url = `https://geocoding-api.open-meteo.com/v1/search?name=${q}&count=1&language=en&format=json`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Geocoding failed (${r.status})`);
      const j = await r.json();
      if (!j.results || !j.results.length) throw new Error(`No results for "${name}"`);
      const g = j.results[0];
      const labelParts = [g.name, g.admin1, g.country].filter(Boolean);
      return {
        name: labelParts.join(", "),
        lat: g.latitude,
        lon: g.longitude,
      };
    };

    const fetchWeather = async (lat, lon) => {
      const params = new URLSearchParams({
        latitude: String(lat),
        longitude: String(lon),
        current: [
          "temperature_2m",
          "relative_humidity_2m",
          "wind_speed_10m",
          "cloud_cover",
          "pressure_msl",
        ].join(","),
        temperature_unit: "celsius",
        wind_speed_unit: "ms",
      });
      const url = `https://api.open-meteo.com/v1/forecast?${params.toString()}`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Weather failed (${r.status})`);
      const j = await r.json();
      const c = j.current;

      return {
        main: {
          temp: c.temperature_2m,
          humidity: c.relative_humidity_2m,
          pressure: c.pressure_msl,
        },
        wind: { speed: c.wind_speed_10m },
        clouds: { all: c.cloud_cover },
      };
    };

    const handleUpdate = async () => {
      setLoading(true);
      setError(null);
      try {
        const resolved = await geocodeName(locationInput || "Pittsburgh");
        setPlace(resolved);
        const w = await fetchWeather(resolved.lat, resolved.lon);
        setWeather(w);                 // <-- updates numbers immediately (visual feedback)
        applyLiveWeatherUpdate(w);     // morph audio in-place if playing
        startPolling(resolved.lat, resolved.lon); // keep live updates tied to new coords
      } catch (e) {
        console.error(e);
        setError(e.message || "Failed to update weather");
      } finally {
        setLoading(false);
      }
    };

    // Initial fetch on mount + start polling; set up visibility handling
    useEffect(() => {
      let mounted = true;
      (async () => {
        setLoading(true);
        try {
          const w = await fetchWeather(place.lat, place.lon);
          if (!mounted) return;
          setWeather(w);              // <-- numbers show on first load
          startPolling(place.lat, place.lon);
        } catch (e) {
          console.error(e);
          setError("Initial weather fetch failed; try Update.");
        } finally {
          setLoading(false);
        }
      })();

      const onVis = () => { visibleRef.current = (document.visibilityState === "visible"); };
      document.addEventListener("visibilitychange", onVis);

      return () => {
        mounted = false;
        document.removeEventListener("visibilitychange", onVis);
        stopPolling();
        hardStop();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // ---------- Polling (live updates) ----------
    const startPolling = (lat, lon) => {
      stopPolling();
      let failCount = 0;
      pollTimerRef.current = setInterval(async () => {
        if (!visibleRef.current) return; // pause when tab hidden
        try {
          const w = await fetchWeather(lat, lon);
          setWeather(w);              // <-- numbers update each poll (visual feedback)
          applyLiveWeatherUpdate(w);  // morph audio smoothly
          failCount = 0;
        } catch (e) {
          console.warn("Poll failed:", e);
          failCount++;
        }
      }, POLL_MS);
    };

    const stopPolling = () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };

    // ---------- Audio helpers ----------
    const createWindNoiseNode = (ctx, windSpeed) => {
      const buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;

      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 200 + windSpeed * 120;
      bp.Q.value = 0.9;

      const g = ctx.createGain();
      const amt = Math.min(0.35, Math.max(0, windSpeed * 0.05));
      g.gain.value = amt;

      src.connect(bp).connect(g);
      return { src, bp, gain: g };
    };

    // Procedural short stereo IR for diffusion (pressure)
    const makeDiffusionIR = (ctx, seconds = 0.25, decay = 2.0) => {
      const rate = ctx.sampleRate;
      const length = Math.max(1, Math.floor(rate * seconds));
      const ir = ctx.createBuffer(2, length, rate);
      for (let ch = 0; ch < 2; ch++) {
        const d = ir.getChannelData(ch);
        for (let i = 0; i < length; i++) {
          const t = i / length;
          const env = Math.pow(1 - t, decay);
          d[i] = (Math.random() * 2 - 1) * 0.4 * env;
        }
      }
      return ir;
    };

    const applyPressureMappings = (ctx, pressure) => {
      // Map 980–1030 hPa → spread cents 8 → 0 (inverse)
      const spread = linMap(pressure, 980, 1030, 8, 0);
      const now = ctx.currentTime;

      // Apply as [-spread, 0, +spread] with gentle time constants
      const oscs = oscRefs.current;
      const dt = 0.08; // seconds smoothing
      if (oscs[0]) oscs[0].detune.setTargetAtTime(-spread, now, dt);
      if (oscs[1]) oscs[1].detune.setTargetAtTime(0,        now, dt);
      if (oscs[2]) oscs[2].detune.setTargetAtTime(+spread,  now, dt);

      // Diffusion mix 980→1030 → 0.25 → 0.05 (inverse)
      const mix = linMap(pressure, 980, 1030, 0.25, 0.05);
      if (diffSendRef.current) {
        diffSendRef.current.gain.cancelScheduledValues(now);
        diffSendRef.current.gain.setTargetAtTime(mix, now, 0.1);
      }
      if (diffReturnRef.current) {
        diffReturnRef.current.gain.cancelScheduledValues(now);
        diffReturnRef.current.gain.setTargetAtTime(1.0, now, 0.1);
      }
    };

    // Morph the *existing* graph to new weather (called by poller & Update)
    const applyLiveWeatherUpdate = (w) => {
      if (!audioCtxRef.current || !isPlaying) return;
      const ctx = audioCtxRef.current;

      // Update refs used by RAF loop
      const cNow = Number(w.clouds?.all ?? cloudsRef.current);
      const hNow = Number(w.main?.humidity ?? humidityRef.current);
      cloudsRef.current = cNow;
      humidityRef.current = hNow;

      // Temperature → base freqs (ramp ~0.8s)
      const temp = Number(w.main?.temp ?? 20);
      const bf = 100 + temp * 3;
      const targets = [bf, bf * 1.5, bf * 2];
      baseFreqsRef.current = targets;
      targets.forEach((f, i) => {
        const osc = oscRefs.current[i];
        if (osc) osc.frequency.setTargetAtTime(f, ctx.currentTime, 0.8);
      });

      // Wind → adjust noise layer center & level (or crossfade on/off)
      const wind = Number(w.wind?.speed ?? 0);
      const wn = windNoiseRef.current;
      if (wind > 2) {
        if (!wn) {
          const node = createWindNoiseNode(ctx, wind);
          node.gain.gain.setValueAtTime(0, ctx.currentTime);
          node.gain.gain.linearRampToValueAtTime(Math.min(0.35, wind * 0.05), ctx.currentTime + 0.2);
          node.gain.connect(filterRef.current);
          node.src.start();
          windNoiseRef.current = node;
        } else {
          wn.bp.frequency.setTargetAtTime(200 + wind * 120, ctx.currentTime, 0.2);
          wn.gain.gain.setTargetAtTime(Math.min(0.35, wind * 0.05), ctx.currentTime, 0.2);
        }
      } else if (wn) {
        wn.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.2);
        setTimeout(() => {
          try { wn.src.stop(); wn.src.disconnect(); wn.bp.disconnect(); wn.gain.disconnect(); } catch {}
          windNoiseRef.current = null;
        }, 220);
      }

      // Pressure → detune spread + diffusion send
      const pressure = Number(w.main?.pressure ?? 1013);
      applyPressureMappings(ctx, pressure);
    };

    // ---------- Audio graph construction ----------
    const startAudio = () => {
      if (isPlaying || !weather) return; // guard
      const ctx = initAudio();
      ctx.resume();

      // --- Safety stage (compressor) ---
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.knee.value = 12;
      comp.ratio.value = 2.5;
      comp.attack.value = 0.005;
      comp.release.value = 0.25;
      compRef.current = comp;

      // --- Master gain with ramping ---
      const master = ctx.createGain();
      master.gain.value = 0.0; // fade in
      masterGainRef.current = master;

      // --- Musical mapping from weather (initial snapshot) ---
      const temp = Number(weather.main?.temp ?? 20);           // °C
      const humidity = Number(weather.main?.humidity ?? 50);   // %
      const wind = Number(weather.wind?.speed ?? 0);           // m/s
      const clouds = Number(weather.clouds?.all ?? 0);         // %
      const pressure = Number(weather.main?.pressure ?? 1013); // hPa

      // seed refs for RAF loop
      cloudsRef.current = clouds;
      humidityRef.current = humidity;

      const baseFreq = 100 + temp * 3; // 100–250-ish typical
      const freqs = [baseFreq, baseFreq * 1.5, baseFreq * 2];
      baseFreqsRef.current = freqs.slice();

      // --- Oscillators + per-osc gains ---
      const oscs = freqs.map((f, i) => {
        const o = ctx.createOscillator();
        o.type = i === 2 ? "triangle" : "sine";
        o.frequency.value = f;
        const g = ctx.createGain();
        g.gain.value = i === 0 ? 0.45 : i === 1 ? 0.28 : 0.22;
        o.connect(g);
        return { o, g };
      });

      // --- Lowpass shaped by humidity ---
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 200 + humidity * 20; // 200–4200 Hz
      lp.Q.value = 0.7;
      filterRef.current = lp;

      // connect osc gains → lp
      oscs.forEach(({ g }) => g.connect(lp));

      // optional wind noise
      let windNode = null;
      if (wind > 2) {
        windNode = createWindNoiseNode(ctx, wind);
        windNode.gain.connect(lp);
        windNode.src.start();
      }
      windNoiseRef.current = windNode;

      // --- Diffusion (Convolver) path: LP → send → convolver → return → master ---
      const diffSend = ctx.createGain();
      const convolver = ctx.createConvolver();
      convolver.normalize = false;
      convolver.buffer = makeDiffusionIR(ctx, 0.25, 2.0);

      const diffReturn = ctx.createGain();
      diffSend.gain.value = 0.0; // pressure will set this
      diffReturn.gain.value = 1.0;

      lp.connect(diffSend);
      diffSend.connect(convolver);
      convolver.connect(diffReturn);

      diffSendRef.current = diffSend;
      convolverRef.current = convolver;
      diffReturnRef.current = diffReturn;

      // --- Dry path: LP → master; Wet path: return → master ---
      lp.connect(master);
      diffReturn.connect(master);

      // master → compressor → destination
      master.connect(comp);
      comp.connect(ctx.destination);

      // start oscillators
      oscs.forEach(({ o }) => o.start());

      // store refs
      oscRefs.current = oscs.map(({ o }) => o);
      oscGainRefs.current = oscs.map(({ g }) => g);

      // smooth fade-in (80 ms)
      const now = ctx.currentTime;
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(master.gain.value, now);
      master.gain.linearRampToValueAtTime(0.6, now + 0.08);

      // ensure RAF sees "playing" immediately
      playingRef.current = true;
      setIsPlaying(true);

      // --- Apply initial pressure mappings (detune + diffusion mix) ---
      applyPressureMappings(ctx, pressure);

      // modulation loop uses live refs (clouds/humidity/baseFreqs)
      const modBase = now;

      const tick = () => {
        if (!playingRef.current) return;
        const t = ctx.currentTime - modBase;

        const cloudsNow = cloudsRef.current;
        const pitchDepth = 0.5 + (cloudsNow / 100) * 8;

        const [b0, b1] = baseFreqsRef.current;
        if (oscRefs.current[0]) {
          const f0 = b0 + Math.sin(t * 0.15 + 0.3) * pitchDepth;
          oscRefs.current[0].frequency.setTargetAtTime(f0, ctx.currentTime, 0.05);
        }
        if (oscRefs.current[1]) {
          const f1 = b1 + Math.sin(t * 0.11 + 1.1) * (pitchDepth * 0.6);
          oscRefs.current[1].frequency.setTargetAtTime(f1, ctx.currentTime, 0.05);
        }

        const humNow = humidityRef.current;
        const baseCut = 200 + humNow * 20;
        const cutoffDepth = 50 + humNow * 2;
        const wob = Math.sin(t * 0.07) * cutoffDepth;
        const target = Math.max(150, baseCut + wob);
        if (filterRef.current) {
          filterRef.current.frequency.setTargetAtTime(target, ctx.currentTime, 0.1);
        }

        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    };

    const softStop = () => {
      if (!isPlaying) return;
      const ctx = audioCtxRef.current;
      if (!ctx) {
        setIsPlaying(false);
        playingRef.current = false;
        stopRAF();
        return;
      }

      // fade out master, then stop nodes
      const now = ctx.currentTime;
      if (masterGainRef.current) {
        masterGainRef.current.gain.cancelScheduledValues(now);
        masterGainRef.current.gain.setValueAtTime(masterGainRef.current.gain.value, now);
        masterGainRef.current.gain.linearRampToValueAtTime(0.0, now + 0.12);
      }

      // stop RAF immediately
      playingRef.current = false;
      stopRAF();

      // give the fade a moment, then cleanup
      setTimeout(() => {
        cleanupNodes();
        setIsPlaying(false);
      }, 140);
    };

    const hardStop = () => {
      playingRef.current = false;
      stopRAF();
      cleanupNodes();
      setIsPlaying(false);
    };

    const cleanupNodes = () => {
      const ctx = audioCtxRef.current;
      try {
        oscRefs.current.forEach((o) => {
          if (o) {
            try { o.stop(); } catch {}
            try { o.disconnect(); } catch {}
          }
        });
        oscGainRefs.current.forEach((g) => {
          if (g) try { g.disconnect(); } catch {}
        });
        if (windNoiseRef.current) {
          try { windNoiseRef.current.src.stop(); } catch {}
          try { windNoiseRef.current.src.disconnect(); } catch {}
          try { windNoiseRef.current.bp.disconnect(); } catch {}
          try { windNoiseRef.current.gain.disconnect(); } catch {}
          windNoiseRef.current = null;
        }
        if (filterRef.current) { try { filterRef.current.disconnect(); } catch {} }

        // Diffusion path cleanup
        if (diffSendRef.current) { try { diffSendRef.current.disconnect(); } catch {} }
        if (convolverRef.current) { try { convolverRef.current.disconnect(); } catch {} }
        if (diffReturnRef.current) { try { diffReturnRef.current.disconnect(); } catch {} }
        diffSendRef.current = null;
        convolverRef.current = null;
        diffReturnRef.current = null;

        if (masterGainRef.current) { try { masterGainRef.current.disconnect(); } catch {} }
        if (compRef.current) { try { compRef.current.disconnect(); } catch {} }
      } finally {
        oscRefs.current = [];
        oscGainRefs.current = [];
        filterRef.current = null;
        masterGainRef.current = null;
        compRef.current = null;
      }
      if (ctx && ctx.state === "suspended") {
        try { ctx.resume(); } catch {}
      }
    };

    // ---------- UI handlers ----------
    const onKeyPress = (e) => {
      if (e.key === "Enter") handleUpdate();
    };

    // Inline style for larger green Play button (JS-only; no CSS edits)
    const playBtnStyle = !isPlaying
      ? {
          // emerald/teal that complements indigo/purple themes
          background: "#22c55e",
          color: "#ffffff",
          padding: "1rem 1.5rem",
          fontSize: "1.15rem",
          border: "none",
          borderRadius: "14px",
          boxShadow: "0 6px 20px rgba(34, 197, 94, 0.35)",
          cursor: "pointer",
          transform: "translateZ(0)", // prevent subpixel jitter on hover
          transition: "transform 120ms ease, box-shadow 120ms ease",
        }
      : {
          // keep Stop styling closer to your existing CSS, just make size consistent
          padding: "1rem 1.5rem",
          fontSize: "1.15rem",
        };

    // ---------- Render ----------
    return React.createElement(
      "div",
      { className: "container" },
      React.createElement(
        "div",
        { className: "header" },
        React.createElement("h1", null, "Weather Sonification"),
        React.createElement(
          "p",
          null,
          "Real-time weather data as an ambient soundscape"
        )
      ),

      React.createElement(
        "div",
        { className: "search-box" },
        React.createElement("input", {
          type: "text",
          value: locationInput,
          onChange: (e) => setLocationInput(e.target.value),
          onKeyPress,
          placeholder: "Enter city name",
          className: "search-input",
        }),
        React.createElement(
          "button",
          {
            className: "btn",
            disabled: loading,
            onClick: handleUpdate,
          },
          loading ? "Updating…" : "Update"
        )
      ),

      React.createElement(
        "div",
        { className: "card" },
        React.createElement(
          "div",
          { className: "controls" },
          React.createElement(
            "button",
            {
              className: `play-btn ${isPlaying ? "stop" : ""}`,
              style: playBtnStyle, // <— bigger & green when not playing
              onClick: () => (isPlaying ? softStop() : startAudio()),
              disabled: !weather || loading,
              onMouseEnter: (e) => {
                if (!isPlaying) e.currentTarget.style.transform = "scale(1.02)";
              },
              onMouseLeave: (e) => {
                if (!isPlaying) e.currentTarget.style.transform = "translateZ(0)";
              },
            },
            isPlaying ? "Stop" : "Play"
          ),
          React.createElement(
            "div",
            { className: "status" },
            weather
              ? `Now playing: ${place.name} (${place.lat.toFixed(2)}, ${place.lon.toFixed(2)})`
              : "Load weather to play."
          )
        )
      ),

      React.createElement(
        "div",
        { className: "stats-grid" },
        React.createElement(
          "div",
          { className: "stat-card" },
          React.createElement("h3", null, "Location"),
          React.createElement("p", null, place.name)
        ),
        React.createElement(
          "div",
          { className: "stat-card" },
          React.createElement("h3", null, "Temperature (°C)"),
          React.createElement("p", null, weather ? weather.main.temp : "—")
        ),
        React.createElement(
          "div",
          { className: "stat-card" },
          React.createElement("h3", null, "Humidity (%)"),
          React.createElement("p", null, weather ? weather.main.humidity : "—")
        ),
        React.createElement(
          "div",
          { className: "stat-card" },
          React.createElement("h3", null, "Wind (m/s)"),
          React.createElement("p", null, weather ? weather.wind.speed : "—")
        ),
        React.createElement(
          "div",
          { className: "stat-card" },
          React.createElement("h3", null, "Clouds (%)"),
          React.createElement("p", null, weather ? weather.clouds.all : "—")
        ),
        React.createElement(
          "div",
          { className: "stat-card" },
          React.createElement("h3", null, "Pressure (hPa)"),
          React.createElement("p", null, weather ? weather.main.pressure : "—")
        )
      ),

      error &&
        React.createElement(
          "div",
          { className: "card" },
          React.createElement("p", { style: { color: "#ffb4b4" } }, error)
        ),

      React.createElement(
        "div",
        { className: "card" },
        React.createElement("h3", null, "Mapping"),
        React.createElement(
          "div",
          { className: "mapping-list" },
          React.createElement(
            "p",
            { className: "mapping-item" },
            React.createElement("span", { className: "mapping-param temp" }, "Temperature"),
            " → Base oscillator frequencies"
          ),
          React.createElement(
            "p",
            { className: "mapping-item" },
            React.createElement("span", { className: "mapping-param humidity" }, "Humidity"),
            " → Low-pass cutoff & wobble"
          ),
          React.createElement(
            "p",
            { className: "mapping-item" },
            React.createElement("span", { className: "mapping-param wind" }, "Wind Speed"),
            " → Noise layer amount"
          ),
          React.createElement(
            "p",
            { className: "mapping-item" },
            React.createElement("span", { className: "mapping-param clouds" }, "Clouds"),
            " → Modulation depth/speed"
          ),
          React.createElement(
            "p",
            { className: "mapping-item" },
            React.createElement("span", { className: "mapping-param pressure" }, "Pressure"),
            " → Micro-detune spread & diffusion mix"
          )
        )
      )
    );
  }

  ReactDOM.render(React.createElement(WeatherSonification), document.getElementById("root"));
})();