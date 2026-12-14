import { useRef, useState, type ClipboardEvent } from "react";
import { Icon } from "../../../components/Icon";

const formats = ["image/png", "image/jpeg", "image/webp"];

function readImage(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const image = new Image();
      image.src = String(reader.result);
      image.decode().then(() => resolve(image.src), reject);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export function useChatImages() {
  const [images, setImages] = useState<string[]>([]);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");

  async function add(files: File[]) {
    if (!files.length || reading) return;
    if (files.some((file) => !formats.includes(file.type)))
      return setError("Choose PNG, JPEG or WebP images.");
    const bytes = images.reduce(
      (sum, url) => sum + atob(url.slice(url.indexOf(",") + 1)).length,
      0,
    );
    if (
      images.length + files.length > 4 ||
      files.reduce((sum, f) => sum + f.size, bytes) > 5 * 1024 * 1024
    )
      return setError("Attach up to 4 images totaling 5 MB or less.");
    setReading(true);
    setError("");
    try {
      const urls = await Promise.all(files.map(readImage));
      setImages([...images, ...urls]);
    } catch {
      setError("Couldn’t read that image. Try another file.");
    } finally {
      setReading(false);
    }
  }

  function onPaste(event: ClipboardEvent) {
    const files = Array.from(event.clipboardData.files).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (!files.length) return;
    event.preventDefault();
    void add(files);
  }

  return {
    images,
    reading,
    error,
    add,
    onPaste,
    replace: (next: string[]) => {
      setImages(next);
      setError("");
    },
  };
}

type Props = { draft: ReturnType<typeof useChatImages>; disabled: boolean };

export function AttachButton({ draft, disabled }: Props) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        hidden
        type="file"
        multiple
        accept={formats.join(",")}
        ref={input}
        onChange={(event) => {
          void draft.add(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <button
        type="button"
        className="attach-image"
        aria-label="Attach images"
        title="Attach images or paste a screenshot"
        disabled={disabled || draft.reading || draft.images.length >= 4}
        onClick={() => input.current?.click()}
      >
        <Icon name="image" size={18} />
      </button>
    </>
  );
}

export function ImagePreviews({ draft, disabled }: Props) {
  if (!draft.images.length && !draft.error && !draft.reading) return null;
  return (
    <div className="image-previews">
      {draft.images.map((url, i) => (
        <div key={i}>
          <img src={url} alt={`Attachment ${i + 1}`} />
          <button
            type="button"
            disabled={disabled || draft.reading}
            aria-label={`Remove image ${i + 1}`}
            onClick={() =>
              draft.replace(draft.images.filter((_, n) => n !== i))
            }
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      ))}
      {draft.reading && <span role="status">Reading images…</span>}
      {draft.error && <span role="alert">{draft.error}</span>}
    </div>
  );
}
