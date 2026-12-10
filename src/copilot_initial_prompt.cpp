#include "copilot_initial_prompt.h"

#include "copilot_launcher.h"
#include "copilot_chat.h"
#include "copilot_native_help.h"

#include "logonomic_cli_addon/launcher_utilities.h"
#include "logonomic_cli_addon/package_source.h"

#include <algorithm>
#include <iterator>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace addon = logonomic::cli_addon;

namespace copilot {

namespace {

template<std::size_t Size>
bool contains(const std::string_view (&values)[Size], std::string_view value)
{
    return std::find(std::begin(values), std::end(values), value) != std::end(values);
}

void unavailable(addon::Invocation_context& context, std::string detail)
{
    context.fail(addon::Result_status::UNAVAILABLE, addon::reason::k_initial_prompt_unavailable, std::move(detail));
}

} // namespace

void prepare_initial_prompt(
    const addon::Prepare_request& request, addon::Launch_patch patch, addon::Invocation_context& context)
{
    const auto& prompt = request.initial_prompt->text;
    static constexpr std::string_view shortcuts[]{"$", "?", "help", "quit", "exit", "exit print"};
    if (trim_native_whitespace(prompt) != prompt || prompt.starts_with('/') || prompt.starts_with('!') ||
        contains(shortcuts, addon::lower(prompt)))
    {
        unavailable(context, "Copilot input shortcuts and surrounding whitespace cannot carry a verbatim first message.");
        return;
    }
    const auto invocation = addon::literal_launcher_invocation(
        request.launcher, request.launch_environment->platform_id, request.launcher_argv);
    const auto environment = addon::environment_pairs(request.launch_environment->effective_environment);
    if (request.launcher.runner_key != addon::k_runner_direct || !invocation ||
        !launcher_invocation(request.launcher, request.launch_environment->platform_id) ||
        !fresh_session_arguments(invocation->argv, environment, Fresh_session_purpose::INTERACTIVE))
    {
        unavailable(context, "The selected invocation does not establish a fresh Direct Copilot session.");
        return;
    }

    const auto program = addon::resolve_program(invocation->argv.front(), environment, request.working_directory);
    if (!program || !addon::native_image(*program)) {
        unavailable(context, "A native Copilot executable is required for first-message delivery.");
        return;
    }

    auto argv = invocation->argv;
    argv.front() = addon::path_to_utf8(*program);
    // Freeze the binary whose features were probed; Copilot can otherwise
    // dispatch to an automatically downloaded executable before startup.
    if (std::find(argv.begin() + 1, argv.end(), "--no-auto-update") == argv.end()) {
        argv.emplace_back("--no-auto-update");
    }
    // An attached operand also carries a message beginning with '-' literally;
    // a separate operand can be parsed as another native CLI option.
    argv.push_back("--interactive=" + prompt);
    patch.argv = std::move(argv);
    patch.initial_prompt = addon::Initial_prompt_acknowledgment{addon::initial_prompt_text_digest_hex(prompt)};
    patch.disposition = addon::Launch_disposition{true, false, false};
    addon::Contract_failure failure;
    if (!addon::validate_launch_patch(patch, request.declared_assets, {}, &failure)) {
        unavailable(context, "The prepared first-message invocation exceeds the launch contract.");
        return;
    }

    const auto help = native_help(addon::path_to_utf8(*program), environment, request.working_directory, context);
    if (context.cancel_requested()) {
        context.fail(addon::Result_status::CANCELLED, "cancelled");
        return;
    }
    if (!help || !help->first_prompt) {
        unavailable(context, "The installed Copilot did not establish native interactive-prompt support.");
        return;
    }
    prepare_chat(request, patch, context);
    context.succeed(addon::encode_launch_patch(patch));
}

} // namespace copilot
