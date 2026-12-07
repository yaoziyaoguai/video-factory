import { ArrowRight, Eye, EyeOff, LoaderCircle, Moon, Pause, Play, RotateCcw, Sun } from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useState, type FormEvent } from "react";
import { authApi, type StudioAuthSession } from "../auth-api.js";
import { useStudioTheme } from "../theme.js";
import "../auth.css";

const LOGIN_REELS = [
  {
    code: "01",
    title: "放映之前",
    meta: "01 · AI DIRECTOR · 暗房试片",
    src: "/media/atelier/projector.webp",
    alt: "暗房里投影机映出的光束",
  },
  {
    code: "02",
    title: "成片定剪",
    meta: "02 · FRAME REVIEW · 审片调色台",
    src: "/media/atelier/grading-desk.webp",
    alt: "调色台上的胶片底片与监视器微光",
  },
] as const;

export default function LoginScreen({ onAuthenticated, notice }: { notice: string; onAuthenticated(session: StudioAuthSession): void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [theme, toggleTheme] = useStudioTheme();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const username = String(form.get("username") ?? "").trim();
    const password = String(form.get("password") ?? "");
    if (!username && !password) {
      setError("请输入用户名和密码。");
      event.currentTarget.querySelector<HTMLInputElement>("#auth-username")?.focus();
      return;
    }
    if (!username) {
      setError("请输入用户名。");
      event.currentTarget.querySelector<HTMLInputElement>("#auth-username")?.focus();
      return;
    }
    if (!password) {
      setError("请输入密码。");
      event.currentTarget.querySelector<HTMLInputElement>("#auth-password")?.focus();
      return;
    }
    setPending(true);
    setError("");
    try {
      onAuthenticated(await authApi.login(username, password));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "登录失败，请重试。");
    } finally {
      setPending(false);
    }
  };

  return <main className="auth-stage">
    <div className="auth-layout">
      <LoginFilm />
      <section className="auth-panel" aria-labelledby="auth-title">
        <button
          type="button"
          className="auth-theme-switch"
          aria-label={theme === "dark" ? "切换到亮色模式" : "切换到深色模式"}
          onClick={toggleTheme}
        >
          {theme === "dark" ? <Sun aria-hidden="true" size={14} /> : <Moon aria-hidden="true" size={14} />}
          <span>{theme === "dark" ? "Geist Light" : "Carbon Dark"}</span>
        </button>
        <motion.div
          className="auth-sheet"
          initial={{ y: 8 }}
          animate={{ y: 0 }}
          transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
        >
          <div className="auth-eyebrow" aria-hidden="true">
            <span className="auth-eyebrow-mark">F</span>
            <span>FRAME STUDIO</span>
          </div>
          <h1 id="auth-title">回到创作现场</h1>
          <p className="auth-subtitle">使用你的工作台账号进入对话编导与审片舞台</p>
          {notice && <p className="auth-error" role="status">{notice}</p>}
          <form className="auth-form" noValidate onSubmit={event => void submit(event)}>
            <div className="auth-field">
              <label htmlFor="auth-username">用户名</label>
              <input id="auth-username" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required autoFocus />
            </div>
            <div className="auth-field">
              <label htmlFor="auth-password">密码</label>
              <div className="auth-password-box">
                <input id="auth-password" name="password" type={showPassword ? "text" : "password"} autoComplete="current-password" required />
                <button
                  type="button"
                  className="auth-password-toggle"
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  aria-pressed={showPassword}
                  onClick={() => setShowPassword(visible => !visible)}
                >
                  {showPassword ? <EyeOff aria-hidden="true" size={16} /> : <Eye aria-hidden="true" size={16} />}
                </button>
              </div>
            </div>
            {error ? <p className="auth-error" role="alert">{error}</p> : null}
            <button className="auth-submit" type="submit" disabled={pending}>
              <span>{pending ? "正在进入" : "进入工作台"}</span>
              {pending ? <LoaderCircle className="auth-spinner-inline" aria-hidden="true" size={17} /> : <ArrowRight className="auth-submit-arrow" aria-hidden="true" size={17} />}
            </button>
          </form>
        </motion.div>
      </section>
    </div>
  </main>;
}

function LoginFilm() {
  const [reelIndex, setReelIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [ended, setEnded] = useState(false);
  const [take, setTake] = useState(0);
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const onVisibility = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  const reel = LOGIN_REELS[reelIndex]!;
  const label = ended ? "重播片头" : paused ? "继续播放片头" : "暂停片头";
  const selectReel = (nextIndex: number) => {
    setReelIndex(nextIndex);
    setTake(n => n + 1);
    setEnded(false);
    setPaused(false);
  };
  return <aside className="auth-filmboard" aria-label="帧间 Frame">
    <figure className="auth-frame">
      <img
        key={`${reel.code}-${take}`}
        src={reel.src}
        alt={reel.alt}
        width={1400}
        height={933}
        style={{ animationPlayState: paused || hidden ? "paused" : "running" }}
        onAnimationEnd={() => setEnded(true)}
      />
      <div className="auth-frame-top">
        <div className="auth-brand"><span className="auth-brand-glyph" aria-hidden="true">F</span> 帧间 Frame</div>
        <span className="auth-reel-code" aria-hidden="true">REEL {reel.code} / 0{LOGIN_REELS.length} · 24FPS</span>
      </div>
      <figcaption>
        <div className="auth-caption-copy">
          <strong>{reel.title}</strong>
          <small>{reel.meta}</small>
        </div>
        <div className="auth-film-controls">
          <div className="auth-reel-switch" role="group" aria-label="切换片头场景">
            {LOGIN_REELS.map((item, index) => (
              <button
                key={item.code}
                type="button"
                className={index === reelIndex ? "auth-reel-dot is-active" : "auth-reel-dot"}
                aria-label={`切换到片头 ${item.code}：${item.title}`}
                aria-pressed={index === reelIndex}
                onClick={() => selectReel(index)}
              >
                {index === reelIndex ? (
                  <motion.span
                    layoutId="auth-reel-pill"
                    className="auth-reel-pill"
                    transition={{ type: "spring", stiffness: 460, damping: 34 }}
                  />
                ) : null}
                <span aria-hidden="true">{item.code}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            className="auth-play-toggle"
            aria-label={label}
            title={label}
            onClick={() => {
              if (ended) { setTake(n => n + 1); setEnded(false); setPaused(false); }
              else setPaused(value => !value);
            }}
          >
            {ended ? <RotateCcw /> : paused ? <Play /> : <Pause />}
          </button>
        </div>
      </figcaption>
    </figure>
  </aside>;
}
