import { HugeiconsIcon } from '@hugeicons/react'
import type { ComponentProps } from 'react'

import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'

interface StudioIconActionProps {
  label: string
  icon: ComponentProps<typeof HugeiconsIcon>['icon']
  onClick?: () => void
  unavailable?: boolean
  pressed?: boolean
  href?: string
  variant?: 'default' | 'outline' | 'destructive'
}

export function StudioIconAction(props: StudioIconActionProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type={props.href ? undefined : 'button'}
            variant={props.variant ?? 'outline'}
            size='icon-lg'
            className='rounded-full aria-disabled:opacity-40 pointer-coarse:size-11'
            render={
              props.href ? (
                <a href={props.href} download='image-studio.png' />
              ) : undefined
            }
            nativeButton={!props.href}
            aria-label={props.label}
            aria-disabled={props.unavailable || undefined}
            aria-pressed={props.pressed}
            onClick={props.unavailable ? undefined : props.onClick}
          />
        }
      >
        <HugeiconsIcon icon={props.icon} aria-hidden='true' />
      </TooltipTrigger>
      <TooltipContent>{props.label}</TooltipContent>
    </Tooltip>
  )
}
