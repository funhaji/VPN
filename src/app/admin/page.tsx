import { cookies } from "next/headers";
import { AdminDashboard } from "@/components/admin-dashboard";
import { AdminLogin } from "@/components/admin-login";
import { hasValidSessionToken, SESSION_COOKIE } from "@/lib/session";
import styles from "./admin-page.module.css";

export default async function Home() {
  const cookieStore = await cookies();
  const hasSession = hasValidSessionToken(cookieStore.get(SESSION_COOKIE)?.value);

  if (!hasSession) {
    return <AdminLogin />;
  }

  return (
    <main className={`${styles.page} min-h-screen`}>
      <header className={`${styles.header} sticky top-0 z-50 border-b border-white/6 backdrop-blur-xl`}>
        <div className="mx-auto flex h-16 max-w-[1720px] items-center justify-between px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-cyan-400 to-blue-500 shadow shadow-cyan-500/30">
              <svg className="h-4 w-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.955 11.955 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
              </svg>
            </div>
            <div className="leading-tight">
              <span className="block text-sm font-semibold tracking-wide text-zinc-100">Astro VPN</span>
              <span className="hidden text-[10px] font-medium uppercase tracking-[0.2em] text-zinc-500 sm:block">Operations console</span>
            </div>
          </div>
          <div className="flex items-center gap-2 rounded-full border border-cyan-400/15 bg-cyan-400/[0.06] px-3 py-1.5">
            <svg aria-hidden="true" className="h-3.5 w-3.5 text-cyan-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path strokeLinecap="round" strokeLinejoin="round" d="M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.5 7-10V6l-7-3Z"/><path strokeLinecap="round" strokeLinejoin="round" d="m9 12 2 2 4-4"/></svg>
            <span className="text-[11px] font-medium tracking-wide text-cyan-100">Protected session</span>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-[1720px] px-3 py-5 sm:px-5 lg:px-8 lg:py-8">
        <AdminDashboard />
      </div>
    </main>
  );
}
