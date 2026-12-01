<script lang="ts">
  import { ACTION_ICONS } from "#shared/action-icons.js";
  export type IconName =
    | "copy"
    | "check"
    | "pencil"
    | "fileText"
    | "download"
    | "paperclip"
    | "link"
    | "ellipsis"
    | "trash"
    | "type"
    | "send"
    | "x"
    | "eye"
    | "eyeOff"
    | "key"
    | "archive"
    | "downloadEach"
    | "userArrow"
    | "chevronDown"
    | "bot";

  let { name, size = 20 }: { name: IconName; size?: number } = $props();
  const action = $derived(
    Object.hasOwn(ACTION_ICONS, name) ? ACTION_ICONS[name as keyof typeof ACTION_ICONS] : null,
  );
</script>

<!-- paths from lucide v1.52.0 (ISC) -->
<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if action}
    {#each action.paths as d (d)}<path {d} />{/each}
    {#each action.circles ?? [] as circle (circle)}<circle {...circle} />{/each}
    {#each action.rects ?? [] as rect (rect)}<rect {...rect} />{/each}
  {:else if name === "copy"}
    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  {:else if name === "check"}
    <path d="M20 6 9 17l-5-5" />
  {:else if name === "pencil"}
    <path
      d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"
    />
    <path d="m15 5 4 4" />
  {:else if name === "fileText"}
    <path
      d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"
    />
    <path d="M14 2v5a1 1 0 0 0 1 1h5" />
    <path d="M10 9H8" />
    <path d="M16 13H8" />
    <path d="M16 17H8" />
  {:else if name === "paperclip"}
    <path
      d="m16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551"
    />
  {:else if name === "link"}
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  {:else if name === "ellipsis"}
    <circle cx="12" cy="12" r="1" />
    <circle cx="12" cy="5" r="1" />
    <circle cx="12" cy="19" r="1" />
  {:else if name === "trash"}
    <path d="M10 11v6" />
    <path d="M14 11v6" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M3 6h18" />
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  {:else if name === "send"}
    <path
      d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"
    />
    <path d="m21.854 2.147-10.94 10.939" />
  {:else if name === "x"}
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  {:else if name === "key"}
    <circle cx="8" cy="8" r="5" />
    <path d="m11.5 11.5 9 9H23v-4h-4v-4h-4M6.5 6.5h.01" />
  {:else if name === "userArrow"}
    <circle cx="8" cy="7" r="4" />
    <path d="M2 21v-2a6 6 0 0 1 10-4.5M14 12h8m-3-3 3 3-3 3" />
  {:else if name === "chevronDown"}
    <path d="m6 9 6 6 6-6" />
  {:else if name === "bot"}
    <path d="M12 8V4H8" />
    <rect width="16" height="12" x="4" y="8" rx="2" />
    <path d="M2 14h2" />
    <path d="M20 14h2" />
    <path d="M15 13v2" />
    <path d="M9 13v2" />
  {:else if name === "type"}
    <path d="M12 4v16" />
    <path d="M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2" />
    <path d="M9 20h6" />
  {/if}
</svg>
