# Separate image-build configuration for the Edge 2.0.0 provider. Keep this in
# its own tofu providers mirror invocation so the same provider source can also
# retain the exact 1.0.1 archive used by legacy v1 modules.
terraform {
  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "= 2.0.0"
    }
  }
}
