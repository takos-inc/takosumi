terraform {
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }
}

variable "cloudflare_account_id" {
  type        = string
  description = "Cloudflare account ID from the selected Takosumi Connection."
}

variable "cloudflare_workers_subdomain" {
  type        = string
  description = "Account subdomain from the selected Takosumi Connection, without .workers.dev."
}

variable "appName" {
  type        = string
  description = "Worker name derived from the app's deployment name."
}

resource "cloudflare_workers_script" "hello" {
  account_id         = var.cloudflare_account_id
  script_name        = var.appName
  main_module        = "index.js"
  compatibility_date = "2025-01-01"
  content            = <<-JS
    export default {
      fetch() {
        const page = `<!doctype html>
    <html lang="en">
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Hello Worker</title>
      <style>
        :root { color-scheme: light dark; font: 100%/1.6 system-ui, sans-serif; }
        body { margin: 0; padding: 1.5rem; min-height: 100svh; box-sizing: border-box; display: grid; place-content: center; }
        main { max-width: 30rem; }
        h1 { margin: .4rem 0; font-size: clamp(2rem, 7vw, 3.5rem); line-height: 1.15; }
        p { margin: .5rem 0; }
        small { display: flex; align-items: center; gap: .5rem; font-weight: 600; }
        small::before { content: ""; background: #159769; width: .65rem; height: .65rem; border-radius: 50%; }
      </style>
      <main>
        <small>Hello Worker</small>
        <h1>It works</h1>
        <p>Your Worker is online. Edit the HTML in <code>main.tf</code> and deploy an update to change this page.</p>
      </main>
    </html>`;
        return new Response(page, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'x-content-type-options': 'nosniff',
          },
        });
      },
    };
  JS
}

resource "cloudflare_workers_script_subdomain" "hello" {
  account_id  = var.cloudflare_account_id
  script_name = cloudflare_workers_script.hello.script_name
  enabled     = true
}

output "worker_name" {
  description = "Deployed Worker script name."
  value       = cloudflare_workers_script.hello.script_name
}

output "url" {
  description = "Public workers.dev URL for the deployed Worker."
  value       = cloudflare_workers_script_subdomain.hello.enabled ? "https://${cloudflare_workers_script.hello.script_name}.${var.cloudflare_workers_subdomain}.workers.dev" : ""
}
