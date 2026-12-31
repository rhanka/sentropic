import { markdownParts, type MarkdownPart } from './markdown.ts';

export function markdownStream(render: (parts: MarkdownPart[]) => void) {
  let latest: string | undefined;
  let rendered: string | undefined;
  let streaming = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush(text: string) {
    rendered = text;
    render(markdownParts(text));
  }

  function schedule() {
    timer = setTimeout(() => {
      timer = undefined;
      if (latest === undefined || latest === rendered) return;
      flush(latest);
      schedule();
    }, 250);
  }

  function stop() {
    clearTimeout(timer);
    timer = undefined;
  }

  return {
    update(text: string, active: boolean) {
      if (text === latest && active === streaming) return;
      latest = text;
      streaming = active;
      if (!active) {
        stop();
        flush(text);
      } else if (timer === undefined) {
        flush(text);
        schedule();
      }
    },
    stop,
  };
}
