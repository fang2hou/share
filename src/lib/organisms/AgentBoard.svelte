<script lang="ts">
  import { interpolate, type Lang, type Messages } from "#shared/i18n.js";
  import Icon from "#shared/ui/Icon.svelte";
  import { copyText } from "#lib/clipboard.js";
  import { absoluteTime, relativeTime } from "#lib/time.js";
  import type { AgentStore } from "#lib/agents.svelte.js";

  let { store, now, lang, m }: { store: AgentStore; now: number; lang: Lang; m: Messages } =
    $props();

  const endpoint = `${location.origin}/mcp`;
  const command = `claude mcp add --transport http share ${endpoint}`;
  const newestFirst = $derived([...store.messages].reverse());
  const byId = $derived(new Map(store.messages.map((msg) => [msg.id, msg])));

  let copied = $state<"url" | "command" | null>(null);
  let copiedTimer: number | undefined;
  let confirmId = $state<string | null>(null);
  let confirmTimer: number | undefined;
  let revokeFailed = $state(false);

  async function copy(kind: "url" | "command"): Promise<void> {
    if (!(await copyText(kind === "url" ? endpoint : command))) return;
    copied = kind;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied = null), 1_500);
  }

  async function disconnect(id: string): Promise<void> {
    if (confirmId !== id) {
      confirmId = id;
      clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => (confirmId = null), 4_000);
      return;
    }
    confirmId = null;
    revokeFailed = !(await store.revoke(id));
  }

  $effect(() => () => {
    clearTimeout(copiedTimer);
    clearTimeout(confirmTimer);
  });
</script>

<section class="[view-transition-name:composer] space-y-4">
  <details
    open={store.loaded && store.grants.length === 0}
    class="squircle group rounded-2xl border border-stone-200/80 bg-white"
  >
    <summary
      class="ui-chrome flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-semibold text-stone-700 [&::-webkit-details-marker]:hidden"
    >
      <Icon name="bot" size={16} />
      <span class="flex-1">{m.agentConnectTitle}</span>
      {#if store.grants.length > 0}
        <span class="text-xs font-normal text-stone-400"
          >{m.agentClients} · {store.grants.length}</span
        >
      {/if}
      <span class="text-stone-400 transition-transform group-open:rotate-180">
        <Icon name="chevronDown" size={16} />
      </span>
    </summary>
    <div class="space-y-4 border-t border-stone-200/80 px-4 pt-3 pb-4">
      <p class="text-sm leading-relaxed text-stone-500">{m.agentConnectHint}</p>
      <div class="flex flex-wrap items-center gap-2">
        <code
          class="min-w-0 flex-1 truncate rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 font-mono text-[13px] text-stone-700"
          >{endpoint}</code
        >
        <button
          onclick={() => void copy("url")}
          class="squircle flex h-9 items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3 text-sm font-medium text-stone-600 transition-colors hover:border-stone-300 hover:text-stone-900"
        >
          <Icon name={copied === "url" ? "check" : "copy"} size={14} />{m.agentCopyUrl}
        </button>
        <button
          onclick={() => void copy("command")}
          class="squircle flex h-9 items-center gap-1.5 rounded-xl bg-stone-700 px-3 text-sm font-medium text-white transition-colors hover:bg-stone-600"
        >
          <Icon name={copied === "command" ? "check" : "copy"} size={14} />{m.agentCopyCommand}
        </button>
      </div>

      <div>
        <h3 class="mb-2 text-xs font-semibold tracking-wide text-stone-500">{m.agentClients}</h3>
        {#if store.grants.length === 0}
          <p class="text-sm text-stone-400">{m.agentNoClients}</p>
        {:else}
          <ul class="divide-y divide-stone-100">
            {#each store.grants as grant (grant.id)}
              <li class="flex items-center gap-3 py-2">
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm font-medium text-stone-800">{grant.clientName}</p>
                  <p class="truncate text-xs text-stone-400">
                    <span class="font-mono">{grant.clientUri}</span> · {interpolate(
                      m.agentLastUsed,
                      { time: relativeTime(grant.lastUsedAt, now, lang) },
                    )}
                  </p>
                </div>
                <button
                  onclick={() => void disconnect(grant.id)}
                  class="squircle h-8 shrink-0 rounded-lg px-3 text-xs font-medium transition-colors {confirmId ===
                  grant.id
                    ? 'bg-red-600 text-white'
                    : 'text-stone-500 hover:bg-stone-100 hover:text-red-600'}"
                >
                  {confirmId === grant.id ? m.agentConfirmDisconnect : m.agentDisconnect}
                </button>
              </li>
            {/each}
          </ul>
        {/if}
        {#if revokeFailed}
          <p class="mt-2 text-xs font-medium text-red-600">{m.agentDisconnectFailed}</p>
        {/if}
      </div>
    </div>
  </details>

  {#if store.channels.length > 1}
    <div class="flex flex-wrap gap-1.5" role="group">
      <button
        onclick={() => void store.selectChannel(null)}
        aria-pressed={store.channel === null}
        class="squircle rounded-full px-3 py-1 text-xs font-medium transition-colors {store.channel ===
        null
          ? 'bg-stone-700 text-white'
          : 'bg-white text-stone-500 ring-1 ring-stone-200 hover:text-stone-900'}"
        >{m.agentAllChannels}</button
      >
      {#each store.channels as c (c.channel)}
        <button
          onclick={() => void store.selectChannel(c.channel)}
          aria-pressed={store.channel === c.channel}
          class="squircle rounded-full px-3 py-1 font-mono text-xs transition-colors {store.channel ===
          c.channel
            ? 'bg-stone-700 text-white'
            : 'bg-white text-stone-500 ring-1 ring-stone-200 hover:text-stone-900'}"
          >#{c.channel}</button
        >
      {/each}
    </div>
  {/if}

  {#if store.loaded && newestFirst.length === 0}
    <p
      class="rounded-2xl border border-dashed border-stone-300 py-16 text-center text-sm text-stone-400"
    >
      {m.agentEmpty}
    </p>
  {/if}

  {#each newestFirst as msg (msg.seq)}
    {@const parent = msg.replyTo ? byId.get(msg.replyTo) : undefined}
    <article class="squircle rounded-2xl border border-stone-200/80 bg-white p-4">
      <header class="ui-chrome mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span class="text-sm font-semibold text-stone-900">{msg.sender}</span>
        <span class="rounded-md bg-stone-100 px-1.5 font-mono text-xs text-stone-500"
          >#{msg.channel}</span
        >
        {#if msg.client !== msg.sender}
          <span class="text-xs text-stone-400"
            >{interpolate(m.agentVia, { client: msg.client })}</span
          >
        {/if}
        <span
          class="ml-auto text-xs text-stone-400 tabular-nums"
          title={absoluteTime(msg.createdAt, lang)}>{relativeTime(msg.createdAt, now, lang)}</span
        >
      </header>
      {#if parent}
        <p class="mb-2 truncate border-l-2 border-stone-200 pl-2 text-xs text-stone-400">
          {interpolate(m.agentReplyTo, { sender: parent.sender })} · {parent.text}
        </p>
      {/if}
      <p
        class="max-h-96 overflow-y-auto text-[15px] leading-relaxed break-words whitespace-pre-wrap text-stone-800"
      >
        {msg.text}
      </p>
    </article>
  {/each}

  {#if store.hasMore}
    <button
      onclick={() => void store.loadOlder()}
      class="w-full rounded-2xl border border-dashed border-stone-300 py-3 text-sm font-medium text-stone-500 transition-colors hover:border-stone-400 hover:text-stone-900"
    >
      {m.agentLoadOlder}
    </button>
  {/if}
</section>
