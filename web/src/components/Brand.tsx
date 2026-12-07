interface BrandProps {
  iconOnly?: boolean;
  className?: string;
}

export function Brand({ iconOnly = false, className = "" }: BrandProps) {
  return (
    <img
      className={`brand ${iconOnly ? "brand-icon" : "brand-logo"} ${className}`}
      src={iconOnly ? "/brand/zuse-code-icon.svg" : "/brand/zuse-code-logo.svg"}
      alt={iconOnly ? "Zuse" : "Zuse Code"}
      width={iconOnly ? 32 : 200}
      height={iconOnly ? 32 : 45}
    />
  );
}
