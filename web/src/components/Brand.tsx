import icon from "../assets/zuse-code-icon.svg";
import logo from "../assets/zuse-code-logo.svg";

interface BrandProps {
  iconOnly?: boolean;
  className?: string;
}

export function Brand({ iconOnly = false, className = "" }: BrandProps) {
  return (
    <img
      className={`brand ${iconOnly ? "brand-icon" : "brand-logo"} ${className}`}
      src={iconOnly ? icon : logo}
      alt={iconOnly ? "Zuse" : "Zuse Code"}
      width={iconOnly ? 32 : 200}
      height={iconOnly ? 32 : 45}
    />
  );
}
