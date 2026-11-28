# Remove a platform installation

Use Python 3 on the Linux Docker host, as the user that owns the installation
files. Pause automated restarts and deployments for the installation. Keep any
backup you need outside the directories selected for deletion.

Save the removal plan outside the installation. Review its Docker daemon,
project names, container IDs, volumes, networks, image tags, Hermes
registration, and disk paths before applying it.

```bash
install_root=/absolute/path/to/personal-platform
plan_file=/absolute/path/outside-the-installation/uninstall-plan.json
python3 "$install_root/ops/uninstall.py" plan --plan "$plan_file"
python3 "$install_root/ops/uninstall.py" apply --plan "$plan_file"
```

The plan covers the checkout itself, including local configuration, build
output, model directories and any archives stored there. The default Docker
project is `personal-platform`. The script also discovers acceptance and
quality projects with containers tied to this checkout. Use repeatable
`--project NAME` for custom project names and retained attempts with orphaned
Docker volumes or networks. When specifying project names, include every
one you intend to remove.

Extend the plan with any corresponding resources outside the defaults:

- Use `--path /absolute/path` for each separately stored archive, override,
  backup directory or cache owned by this installation. The plan lists
  writable bind paths outside the removal scope for review.
- Use `--image REPOSITORY:TAG` for image tags dedicated to this installation.
  Image removal requires an explicit tag. On a dedicated test host, include the
  application, runtime and service tags you own and have reviewed.
- Use `--builder NAME` for each dedicated local `docker-container` Buildx
  builder. Removing it also removes its local cache. The default Docker
  builder and the cache of other builders are shared host resources.
- Use `--hermes-home /absolute/path/to/.hermes` if you installed the optional
  Hermes integration. The script removes the `personal_platform` MCP
  registration for this checkout. Hermes downloads and configuration backups may
  contain user documents and settings from other installations. Select an individual
  path with `--path` only after verifying ownership and preserving needed data.

Apply rechecks the plan and stops on a changed resource or a shared resource
with an outside container. A partial operation can resume from the same plan
when its remaining resources still match. Keep a copy of the script outside
the installation if you need to retry after its directory has gone. The plan
is retained as a record. Docker Engine, operating-system packages, shared
caches and cloud registry resources are managed separately. On a disposable
VM, replacing the VM and its test disks restores the original system state.

## الإزالة

شغّل `plan` من مضيف Docker مع تحديد موقع للخطة خارج مجلد التثبيت. راجع
الحاويات والأقراص والصور والمسارات الظاهرة ثم شغّل `apply` بنفس الخطة.
يشمل الحذف مجلد تثبيت المنصة وبيانات Docker التابعة له. أضف مسارات الأرشيف
أو النسخ الاحتياطية خارج التثبيت عبر `--path`، والصور المخصصة عبر
`--image`، ومجلد Hermes عند استخدام التكامل عبر `--hermes-home`.
