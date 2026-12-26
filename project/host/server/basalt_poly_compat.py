"""Adapt a private PolyStrata run config to the installed native executable."""
import re
import subprocess


def native_flags(executable):
    result = subprocess.run(
        [executable, "--help"], capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=20,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    help_text = result.stdout + "\n" + result.stderr
    flags = set(re.findall(r"(?<![\w-])--[a-z][a-z0-9-]*", help_text))
    if result.returncode not in (0, 2) or not {"--model", "--serve", "--kv"} <= flags:
        raise RuntimeError("PolyStrata 参数检测失败，请检查引擎及 CUDA 运行库：" + help_text[-1500:])
    return flags


def adapt_config(config, flags):
    # Never edit the imported model config. The HTTP server adds --serve itself.
    cfg = dict(config)
    for key in ("args", "args_written", "user_args"):
        if key in cfg:
            cfg[key] = [arg for arg in cfg[key] if arg != "--serve"]
    if "--expert-profile-save" not in flags:
        cfg.pop("expert_profile_save", None)
        cfg.pop("expert_profile_save_every", None)
        # These are Strata's STRP binary rankings. PolyStrata's --expert-profile
        # reads/writes text counts; pointing it at STRP would disable its built-in
        # profile and overwrite the original file. Keep PolyStrata's native
        # profile selection and any explicitly configured --expert-profile.
        for key in ("args", "args_written", "user_args"):
            if key not in cfg:
                continue
            source, args, index = cfg[key], [], 0
            while index < len(source):
                if source[index] in ("--expert-profile-save", "--expert-profile-save-every"):
                    index += 2
                else:
                    args.append(source[index])
                    index += 1
            cfg[key] = args
    elif "--expert-profile-save-every" not in flags:
        cfg.pop("expert_profile_save_every", None)
    return cfg
