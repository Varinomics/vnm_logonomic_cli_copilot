#include "copilot_chat.h"

#include "copilot_launcher.h"
#include "copilot_native_help.h"

#include "logonomic_cli_addon/package_source.h"

#include <algorithm>
#include <cstdlib>
#include <filesystem>
#include <sstream>

namespace copilot {
namespace addon = logonomic::cli_addon;
namespace fs = std::filesystem;

namespace {

constexpr std::string_view k_assets[]{
    "assets/copilot-chat/plugin.json",
    "assets/copilot-chat/com.github.copilot/extensions/logonomic-chat/extension.mjs",
    "assets/copilot-chat/com.github.copilot/extensions/logonomic-chat/native_chat.mjs",
    "assets/copilot-chat/com.github.copilot/extensions/logonomic-chat/session_chat_native_endpoint.mjs",
};

std::optional<fs::path> registration(const addon::Session_chat_target& target, addon::Invocation_context& context)
{
    if (context.cancel_requested() || !target.binding.is_object() || target.binding.as_object().size() != 1) {
        return std::nullopt;
    }
    const auto* value = target.binding.find("directory");
    if (!value || !value->is_string() || value->as_string().find('\0') != std::string::npos) {
        return std::nullopt;
    }
    const auto directory = addon::path_from_utf8(value->as_string());
    return directory.is_absolute() ? std::optional(directory / "native-chat.json") : std::nullopt;
}

} // namespace

void prepare_chat(const addon::Prepare_request& request, addon::Launch_patch& patch, addon::Invocation_context& context)
{
    if (!request.session_chat) {
        return;
    }
    patch.session_chat = addon::Session_chat_preparation{
        false, addon::Json_value::object(), "copilot_chat_requires_explicit_experimental_direct_launch"};
    const auto invocation = addon::literal_launcher_invocation(
        request.launcher, request.launch_environment->platform_id, request.launcher_argv);
    const auto environment = addon::environment_pairs(request.launch_environment->effective_environment);
    if (request.launcher.runner_key != addon::k_runner_direct || !invocation ||
        !launcher_invocation(request.launcher, request.launch_environment->platform_id) ||
        !fresh_session_arguments(invocation->argv, environment, Fresh_session_purpose::INTERACTIVE) ||
        std::find(invocation->argv.begin(), invocation->argv.end(), "--experimental") == invocation->argv.end() ||
        std::find(invocation->argv.begin(), invocation->argv.end(), "--no-experimental") != invocation->argv.end())
    {
        return;
    }
    for (const auto asset : k_assets) {
        if (std::find(request.declared_assets.begin(), request.declared_assets.end(), asset) == request.declared_assets.end()) {
            patch.session_chat->reason = "copilot_chat_assets_unavailable";
            return;
        }
    }
    const auto program = addon::resolve_program(invocation->argv.front(), environment, request.working_directory);
    if (!program || !addon::native_image(*program)) {
        patch.session_chat->reason = "copilot_chat_native_program_unavailable";
        return;
    }
    const auto help = native_help(addon::path_to_utf8(*program), environment, request.working_directory, context);
    if (!help || !help->chat || context.cancel_requested()) {
        patch.session_chat->reason = "copilot_chat_native_extension_unavailable";
        return;
    }
    const auto version = addon::probe({addon::path_to_utf8(*program), "--no-auto-update", "--version"},
        environment, request.working_directory, 5000, context);
    constexpr std::string_view labels[]{"GitHub Copilot CLI"};
    std::string normalized_version;
    if (version && version->output.size() <= 65536) {
        std::istringstream lines(version->output);
        for (std::string line; std::getline(lines, line);) {
            line = addon::trim(line);
            // Stock 1.0.124 prints a sentence: "GitHub Copilot CLI 1.0.124."
            // Retain all lines so the shared parser still rejects conflicting
            // labelled versions and ignores unrelated native update notices.
            if (addon::lower(line).starts_with("github copilot cli ") && line.ends_with('.')) {
                line.pop_back();
            }
            normalized_version += line + '\n';
        }
    }
    const auto parsed = addon::parse_version_stream(normalized_version, labels);
    if (!parsed || !addon::version_is_at_least(*parsed, 1, 0, 124)) {
        patch.session_chat->reason = "copilot_chat_requires_1_0_124_or_newer";
        return;
    }
    // Both locations are supplied by the host's immutable adapter generation,
    // never by a browser request or the selected terminal environment.
    const char* package_value = std::getenv("LOGONOMIC_ADDON_PACKAGE_ROOT");
    const char* scratch_value = std::getenv("LOGONOMIC_ADDON_SCRATCH_DIR");
    if (!package_value || !scratch_value) {
        patch.session_chat->reason = "copilot_chat_custody_unavailable";
        return;
    }
    const fs::path package_root(package_value);
    const fs::path scratch(scratch_value);
    if (!package_root.is_absolute() || !scratch.is_absolute()) {
        patch.session_chat->reason = "copilot_chat_custody_unavailable";
        return;
    }
    const auto directory = scratch / ("copilot-chat-" + addon::random_nonce_hex());
    std::error_code error;
    if (!fs::create_directory(directory, error)) {
        patch.session_chat->reason = "copilot_chat_directory_unavailable";
        return;
    }
    fs::permissions(directory, fs::perms::owner_all, fs::perm_options::replace, error);
    if (error) {
        fs::remove(directory, error);
        patch.session_chat->reason = "copilot_chat_directory_unavailable";
        return;
    }
    auto candidate = patch;
    auto argv = patch.argv.value_or(invocation->argv);
    argv.front() = addon::path_to_utf8(*program);
    if (std::find(argv.begin(), argv.end(), "--no-auto-update") == argv.end()) {
        argv.emplace_back("--no-auto-update");
    }
    argv.emplace_back("--plugin-dir");
    argv.push_back(addon::path_to_utf8(package_root / "assets/copilot-chat"));
    candidate.argv = std::move(argv);
    candidate.set.emplace_back("VNM_COPILOT_CHAT_DIRECTORY", addon::path_to_utf8(directory));
    auto binding = addon::Json_value::object();
    binding.set("directory", addon::Json_value(addon::path_to_utf8(directory)));
    candidate.session_chat = addon::Session_chat_preparation{true, std::move(binding), {}};
    addon::Contract_failure failure;
    if (!addon::validate_launch_patch(candidate, request.declared_assets, {}, &failure)) {
        fs::remove(directory, error);
        patch.session_chat->reason = "copilot_chat_launch_invalid";
        return;
    }
    patch = std::move(candidate);
}

Chat_provider::Chat_provider() : m_native(registration) {}
void Chat_provider::handle(addon::Invocation_context& context) { m_native.handle(context); }

} // namespace copilot
