"""Launch the interactive demo without installing the package: python adc/run_demo.py."""

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent / 'src'))

from adc.app import main


if __name__ == '__main__':
    main(['--gui', *sys.argv[1:]])
