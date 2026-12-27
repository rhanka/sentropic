<script lang="ts">
  let { image, label }: { image: string; label: string } = $props();
  let preview: HTMLCanvasElement;
  $effect(() => {
    const ctx = preview.getContext('2d');
    if (!ctx) return;
    const bytes = atob(image);
    const palette = ['#182638','#8591a4','#fff','#edaa13'];
    for (let i = 0; i < bytes.length * 4; i++) {
      ctx.fillStyle = palette[(bytes.charCodeAt(i >> 2) >> (6 - (i % 4) * 2)) & 3];
      ctx.fillRect(i % 96, Math.floor(i / 96), 1, 1);
    }
  });
</script>
<canvas bind:this={preview} width="96" height="56" role="img" aria-label={label}></canvas>
