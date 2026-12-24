# Added to git-sh-i18n by VSCodroid. Git does this with git-sh-i18n--envsubst, a program of its own, and Android
# does not let the app start one from here. Names like $name and ${name} give way to their
# values; nothing else in the message is looked at.
eval_gettext () (
	rest=$1
	while :
	do
		case "$rest" in
		*\$*) ;;
		*) break ;;
		esac
		printf "%s" "${rest%%\$*}"
		rest=${rest#*\$}
		case "$rest" in
		{*}*)
			name=${rest#?}
			name=${name%%\}*}
			as_written="{$name}"
			;;
		*)
			name=${rest%%[!A-Za-z0-9_]*}
			as_written=$name
			;;
		esac
		case "$name" in
		""|[0-9]*|*[!A-Za-z0-9_]*)
			printf "%s" "\$"
			;;
		*)
			rest=${rest#"$as_written"}
			eval "printf '%s' \"\${$name}\""
			;;
		esac
	done
	printf "%s" "$rest"
)
