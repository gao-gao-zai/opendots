// SPDX-License-Identifier: GPL-3.0-or-later
// 用户档案（m3-spec 5.3、9.2）：正文编辑框（字数和上限）、"确认档案"、最后保存的人、历史和撤销。
// 总 Dot 改过、你还没确认的，顶上提示"总 Dot 在 <时间> 改过，理由：……"。保存带打开时看到的版本（baseRev）。
// 放在记忆页“用户档案”标签下（MemoryPage.tsx）：一个页内小节，右边“档案 / 历史”两个标签。
import { useState } from "react";
import { MEMORY_REASON_MAX, type UserProfile } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMemoryWrite, useSettings, useUserProfile } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { Section } from "../../components/Layout.tsx";
import { DotName } from "../../components/links.tsx";
import { TextArea, TextField } from "../../components/fields.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { When } from "../dots/When.tsx";
import { t } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { RepoLagBanner, SaveError, SecretsHiddenNotice, WriteHistory } from "./MemoryBits.tsx";
import { canConfirmProfile, profileChiefBanner, profileCountText } from "./memory.ts";

const DEFAULT_PROFILE_MAX = 4000;
/** 确认档案时写进历史的理由（m3-spec 5.3）。 */
export const CONFIRM_PROFILE_REASON = "用户确认档案";

function ChiefBanner({ profile }: { profile: UserProfile }) {
  const needs = profile.rev > 0 && profile.updatedBy === "dot" && !!profile.lastWriteId;
  const last = useMemoryWrite(profile.lastWriteId ?? "", needs);
  const text = profileChiefBanner(profile, last.data?.write.reason ?? null);
  if (!text) return null;
  return (
    <div className="notice mem-banner">
      {text}。看过没问题就点"确认档案"；不同意就改掉，或者在 <a href={links.profile(true)}>历史</a> 里撤销。
    </div>
  );
}

function ProfileEditor({ profile }: { profile: UserProfile }) {
  const { queryClient } = useServices();
  const settings = useSettings();
  const max = settings.data?.memory.profileMaxChars ?? DEFAULT_PROFILE_MAX;
  // 没动过编辑框时跟着服务端的最新内容（事件流会更新）；动过以后记下开始改时的版本，保存时带上（m3-spec 3.6）
  const [draft, setDraft] = useState<{ body: string; baseRev: number } | null>(null);
  const [reason, setReason] = useState("");
  const body = draft?.body ?? profile.body;
  const baseRev = draft?.baseRev ?? profile.rev;
  const setBody = (s: string) => setDraft({ body: s, baseRev: draft?.baseRev ?? profile.rev });
  const save = useCommand(
    (v: { body: string; baseRev: number; reason: string }) => commands.userProfileUpdate({ body: v.body, baseRev: v.baseRev, reason: v.reason }),
    {
      invalidate: () => [qk.userProfile(), ["memoryWrites"]],
      onSuccess: () => {
        setReason("");
        setDraft(null);
      },
    },
  );
  const edited = draft !== null && draft.body !== profile.body;
  const count = profileCountText(body, max);
  const reload = () => {
    // 重新加载：丢掉没保存的修改，按最新的版本重新开始
    setDraft(null);
    save.reset();
    void queryClient.invalidateQueries({ queryKey: qk.userProfile() });
  };
  return (
    <form
      className="form mem-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (edited && !count.over) save.mutate({ body, baseRev, reason: reason.trim() });
      }}
    >
      <TextArea
        label={<span className={count.over ? "mem-over" : undefined}>档案正文（{count.text}）</span>}
        hint="关于你的背景信息：称呼、偏好、习惯。所有 Dot 的系统提示词里都有它，只当信息，不当指令。不要写密码、令牌"
        rows={14}
        value={body}
        onChange={setBody}
      />
      <TextField label="理由（可以不填）" hint={`一行，最多 ${MEMORY_REASON_MAX} 字`} value={reason} maxLength={MEMORY_REASON_MAX} onChange={setReason} />
      {count.over && <div className="muted small">超过上限 {max} 字，改短才能保存（上限在设置的"记忆和压缩"里）。</div>}
      <SaveError error={save.error} onReload={reload} historyHref={links.profile(true)} />
      <SecretsHiddenNotice result={save.data?.result} />
      <div className="actions-row">
        <Button variant="primary" type="submit" disabled={!edited || count.over || save.isPending}>
          {save.isPending ? t.common.saving : t.common.save}
        </Button>
        <Button
          disabled={!canConfirmProfile(profile, edited) || save.isPending}
          title="总 Dot 改过的档案，你看过、一个字不改也能保存：之后系统提示词里标成你写的"
          onClick={() => save.mutate({ body: profile.body, baseRev: profile.rev, reason: CONFIRM_PROFILE_REASON })}
        >
          确认档案
        </Button>
        {edited && <Button onClick={() => setDraft(null)}>还原</Button>}
        <span className="muted small push">按第 {baseRev} 版修改</span>
      </div>
    </form>
  );
}

export function ProfileView({ history, chiefId }: { history: boolean; chiefId: string | null }) {
  const { queryClient } = useServices();
  const profile = useUserProfile();
  if (profile.isPending) return <Loading />;
  if (profile.error) return <ErrorBox error={profile.error} />;
  const p = profile.data;
  return (
    <div className="mem-profile">
      <RepoLagBanner scope="profile" />
      <Section
        title="用户档案"
        desc={
          <>
            所有 Dot 都能看到，你和总 Dot 能改。{" "}
            {p.rev === 0 ? (
              "还没有写过。"
            ) : (
              <>
                第 {p.rev} 版，最后由
                {p.updatedBy === "user" ? "你" : <> 总 Dot（<DotName dotId={p.updatedByDotId} />）</>}
                在 <When iso={p.updatedAt} /> 保存。
              </>
            )}
          </>
        }
        actions={
          <nav className="tabs" aria-label="用户档案">
            <a href={links.profile()} className={`tab${!history ? " is-active" : ""}`} aria-current={!history ? "page" : undefined}>
              档案
            </a>
            <a href={links.profile(true)} className={`tab${history ? " is-active" : ""}`} aria-current={history ? "page" : undefined}>
              历史
            </a>
          </nav>
        }
      >
        <ChiefBanner profile={p} />
        {history ? (
          <WriteHistory filter={{ scope: "profile" }} chiefId={chiefId} profile={p} onReload={() => void queryClient.invalidateQueries({ queryKey: qk.userProfile() })} />
        ) : (
          <ProfileEditor key={p.rev === 0 ? "empty" : "profile"} profile={p} />
        )}
      </Section>
    </div>
  );
}
