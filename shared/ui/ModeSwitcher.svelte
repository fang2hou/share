<script module lang="ts">
  export type AppMode = "text" | "file" | "agent";
  export const APP_MODES: readonly AppMode[] = ["text", "file", "agent"];
</script>

<script lang="ts">
  import Icon, { type IconName } from "#shared/ui/Icon.svelte";

  let {
    mode,
    onPick,
    labelText,
    labelFiles,
    labelAgents,
  }: {
    mode: AppMode;
    onPick: (mode: AppMode) => void;
    labelText: string;
    labelFiles: string;
    labelAgents: string;
  } = $props();

  const options = $derived<{ mode: AppMode; icon: IconName; label: string }[]>([
    { mode: "text", icon: "type", label: labelText },
    { mode: "file", icon: "paperclip", label: labelFiles },
    { mode: "agent", icon: "bot", label: labelAgents },
  ]);
  const index = $derived(APP_MODES.indexOf(mode));
</script>

<div
  class="squircle relative flex items-center rounded-[14px] border border-stone-200/80 bg-white p-1 shadow-sm"
  role="group"
  aria-label={options.map((o) => o.label).join(" / ")}
>
  <span
    class="absolute inset-y-1 left-1 w-[calc((100%-0.5rem)/3)] rounded-[9px] bg-stone-200 transition-transform duration-200 ease-out"
    style:transform="translateX({index * 100}%)"
    aria-hidden="true"
  ></span>
  {#each options as option (option.mode)}
    <button
      onclick={() => onPick(option.mode)}
      aria-pressed={mode === option.mode}
      title={option.label}
      class="relative z-10 size-(--header-control-height) flex items-center justify-center rounded-lg transition-colors duration-200 {mode ===
      option.mode
        ? 'text-stone-900'
        : 'text-stone-400 hover:text-stone-700'}"
    >
      <Icon name={option.icon} size={14} />
    </button>
  {/each}
</div>
