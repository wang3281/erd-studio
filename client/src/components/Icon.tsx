function IconPaths({ name }: { name: string }) {
  switch (name) {
    case "import":
      return <path d="M12 3v10m0 0l4-4m-4 4L8 9M5 21h14" />;
    case "undo":
      return <path d="M9 7H5v4M5 11a7 7 0 117 7h-3" />;
    case "redo":
      return <path d="M15 7h4v4M19 11a7 7 0 10-7 7h3" />;
    case "entity":
      return <path d="M4 6h16M4 12h16M4 18h16M8 4v16" />;
    case "layout":
      return <path d="M4 4h7v7H4zm9 0h7v5h-7zM4 13h5v7H4zm9 3h7v4h-7z" />;
    case "link":
      return <path d="M10.5 13.5l3-3m-5.5 6H7a4 4 0 010-8h3m4 0h3a4 4 0 010 8h-3" />;
    case "open":
      return <path d="M4 19V7a2 2 0 012-2h4l2 2h6a2 2 0 012 2v10a2 2 0 01-2 2H6a2 2 0 01-2-2z" />;
    case "save":
      return <path d="M5 21V5h11l3 3v13H5zm3-9h8m-8 4h6M8 5v4h6V5" />;
    case "export":
      return <path d="M12 21V11m0 0l4 4m-4-4l-4 4M5 7h14" />;
    case "spark":
      return <path d="M12 3l1.8 4.7L18.5 9l-4.7 1.3L12 15l-1.8-4.7L5.5 9l4.7-1.3L12 3z" />;
    case "settings":
      return <path d="M12 8.5A3.5 3.5 0 1112 15.5 3.5 3.5 0 0112 8.5zm0-5.5l1.2 2.4 2.7.4.7 2.6 2 1.8-1 2.5 1 2.5-2 1.8-.7 2.6-2.7.4L12 21l-1.2-2.4-2.7-.4-.7-2.6-2-1.8 1-2.5-1-2.5 2-1.8.7-2.6 2.7-.4L12 3z" />;
    case "theme":
      return <path d="M20 12.5A8.5 8.5 0 1111.5 4 6.5 6.5 0 0020 12.5z" />;
    case "sidebar":
      return <path d="M4 5h16v14H4zM9.5 5v14" />;
    case "tools":
      return <path d="M4 7h9m4 0h3M4 17h3m4 0h9M15 4.5v5M9 14.5v5" />;
    case "invite":
      return <path d="M10 12a3.5 3.5 0 100-7 3.5 3.5 0 000 7zm-6 7a6 6 0 0112 0M18 8v6m3-3h-6" />;
    case "sun":
      return <path d="M12 8a4 4 0 100 8 4 4 0 000-8zm0-5v2m0 14v2M3 12h2m14 0h2M5.6 5.6L7 7m10 10l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4" />;
    case "close":
      return <path d="M6 6l12 12M18 6L6 18" />;
    case "chevron":
      return <path d="M9 6l6 6-6 6" />;
    case "fit":
      return <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />;
    case "copy":
      return <path d="M9 9h11v11H9zM5 15H4V4h11v1" />;
    case "key":
      return <path d="M8 16a4 4 0 100-8 4 4 0 000 8zm4-4h9v3m-3-3v2.5" />;
    case "path":
      return <path d="M6 8a2 2 0 100-4 2 2 0 000 4zm12 12a2 2 0 100-4 2 2 0 000 4zM6 8v6a4 4 0 004 4h6" />;
    case "search":
      return <path d="M11 5a6 6 0 100 12 6 6 0 000-12zm4.5 10.5L20 20" />;
    default:
      return <path d="M5 12h14" />;
  }
}

export function Icon({ name }: { name: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <IconPaths name={name} />
    </svg>
  );
}
